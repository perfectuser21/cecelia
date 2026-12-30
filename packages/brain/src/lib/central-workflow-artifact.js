import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import unzipper from 'unzipper';
import { resolveGitHubToken } from '../github-credentials.js';
import { validateGitSource } from '../workflow-authoring/fixed-git-source.js';

const repo = 'perfectuser21/zenithjoy-skills';
const api = `https://api.github.com/repos/${repo}/actions`;
const maxArchive = 16 * 1024 * 1024;
const maxFile = 4 * 1024 * 1024;
const maxExpanded = 64 * 1024 * 1024;
const maxFiles = 2048;
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const validId = id => Number.isSafeInteger(id) && id > 0;

function fail(reason) {
  const code = 'CENTRAL_ARTIFACT_' + reason;
  throw Object.assign(Error(code), { code, status: ['UNAVAILABLE', 'DEADLINE'].includes(reason) ? 503 : 422 });
}

async function findCentralRun(revision, request) {
  const runs = await request(`workflows/lint-skills.yml/runs?head_sha=${revision}&event=push&branch=main&status=success&per_page=100`);
  const [run] = runs.workflow_runs ?? [];
  if (runs.total_count !== 1 || runs.workflow_runs?.length !== 1 || !validId(run?.id)
    || run.path !== '.github/workflows/lint-skills.yml' || run.event !== 'push' || run.head_branch !== 'main'
    || run.head_sha !== revision || run.status !== 'completed' || run.conclusion !== 'success'
    || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo
    || !validId(run.repository.id) || run.head_repository.id !== run.repository.id) fail('RUN');

  return run;
}

function actionsReader(fetchFn, headers, signal) {
  return async path => {
    signal.throwIfAborted();
    const response = await fetchFn(`${api}/${path}`, { headers, signal, redirect: 'error' });
    if (!response.ok) fail('UNAVAILABLE');
    return response.json();
  };
}

/** 管理技能从固定 Git 原件安装，仅复用中央主线运行身份，不借用其他流程的包。 */
export async function readManagementChecks(revision, runId, {fetchFn = globalThis.fetch, token, signal}) {
  if (!token || !validId(runId) || !/^[a-f0-9]{40}$/.test(revision)) fail('RUN');
  const request = actionsReader(fetchFn, { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` }, signal);
  const run = await findCentralRun(revision, request);
  if (run.id !== runId || !validId(run.run_attempt)) fail('RUN');
  const jobs = await request(`runs/${run.id}/jobs?filter=latest&per_page=100`);
  const matches = jobs.jobs?.filter(j => j.name === 'lint-skills');
  const job = matches?.[0];
  if (matches?.length !== 1 || jobs.total_count !== jobs.jobs.length || !validId(job.id)
    || job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== revision
    || job.status !== 'completed' || job.conclusion !== 'success') fail('JOB');
  const checks = ['回读独立核验版本并实测中央工作流包', '工作流组装与活动独立验收', '管理技能同版更新、实载读回与回退'];
  const steps = checks.map(name => {
    const found = job.steps?.filter(step => step.name === name);
    if (found?.length !== 1 || found[0].status !== 'completed' || found[0].conclusion !== 'success') fail('STEP');
    return { name, number: found[0].number, conclusion: found[0].conclusion };
  });
  return { run_id: run.id, run_attempt: run.run_attempt, job_id: job.id, steps };
}

async function findArtifact(revision, request) {
  const run = await findCentralRun(revision, request);
  const index = await request(`runs/${run.id}/artifacts?per_page=100`);
  if (!Array.isArray(index.artifacts) || index.total_count !== index.artifacts.length) fail('INDEX');
  const matches = index.artifacts.filter(a => a.name === `workflow-bundles-${revision}`);
  const [artifact] = matches;
  const origin = artifact?.workflow_run;
  if (matches.length !== 1 || !validId(artifact.id) || artifact.expired !== false
    || !(Date.parse(artifact.expires_at) > Date.now()) || !validId(artifact.size_in_bytes)
    || artifact.size_in_bytes > maxArchive || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
    || origin?.id !== run.id || origin.head_sha !== revision || origin.head_branch !== 'main'
    || origin.repository_id !== run.repository.id || origin.head_repository_id !== run.repository.id) fail('INDEX');
  return artifact;
}

function downloadTarget(response) {
  const location = response.headers.get('location');
  if (response.status !== 302 || !URL.canParse(location)) fail('REDIRECT');
  const url = new URL(location);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !(/^(?:productionresults[a-z0-9]+\.blob\.core\.windows\.net|(?:[a-z0-9-]+\.)+actions\.githubusercontent\.com)$/).test(url.hostname)) fail('REDIRECT');
  return url.href;
}

async function readBytes(stream, expected, signal, reason) {
  const bytes = Buffer.alloc(expected);
  let size = 0;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    if (size + chunk.length > expected) fail(reason);
    bytes.set(chunk, size);
    size += chunk.length;
  }
  if (size !== expected) fail(reason);
  return bytes;
}

function verifyContents(files, revision) {
  const pending = new Set(files.keys());
  for (const [path, bytes] of files) {
    if (!/^[a-z][a-z0-9_.-]{0,99}\/bundle\.json$/.test(path)) continue;
    const key = path.split('/')[0];
    const bundle = JSON.parse(bytes.toString('utf8'));
    if (bundle.schema !== 'workflow-foundation-bundle/v1' || bundle.repo !== repo || bundle.revision !== revision
      || bundle.workflows?.length !== 1 || bundle.workflows[0].key !== key || !Array.isArray(bundle.components)
      || bundle.components.length < 2 || bundle.components.filter(c => c.kind === 'repo').length !== 1) fail('ZIP');
    pending.delete(path);
    for (const component of bundle.components) {
      if (component.repo !== repo || component.revision !== revision) fail('ZIP');
      if (component.kind === 'repo') continue;
      validateGitSource(component, { central: true });
      const name = `${key}/${repo}/${revision}/${component.path}`;
      if (!pending.delete(name) || digest(files.get(name)) !== component.digest) fail('ZIP');
    }
  }
  if (pending.size) fail('ZIP');
}

async function unpack(bytes, revision, signal) {
  const directory = await unzipper.Open.buffer(bytes);
  if (!directory.files.length || directory.files.length > maxFiles
    || directory.offsetToStartOfCentralDirectory + directory.sizeOfCentralDirectory > bytes.length) fail('ZIP');
  const files = new Map();
  let expanded = 0;
  for (const entry of directory.files) {
    signal.throwIfAborted();
    const type = (entry.externalFileAttributes >>> 16) & 0o170000;
    const offset = entry.offsetToLocalFileHeader;
    if (![offset, entry.compressedSize, entry.uncompressedSize].every(Number.isSafeInteger)) fail('ZIP');
    const localNameLength = bytes.readUInt16LE(offset + 26);
    const dataOffset = offset + 30 + localNameLength + bytes.readUInt16LE(offset + 28);
    expanded += entry.uncompressedSize;
    if (entry.type !== 'File' || (type && type !== 0o100000) || (entry.flags & 1)
      || ![0, 8].includes(entry.compressionMethod) || files.has(entry.path)
      || entry.uncompressedSize > maxFile || expanded > maxExpanded
      || dataOffset + entry.compressedSize > directory.offsetToStartOfCentralDirectory
      || entry.signature !== 0x02014b50 || bytes.readUInt32LE(offset) !== 0x04034b50
      || bytes.readUInt16LE(offset + 6) !== entry.flags || bytes.readUInt16LE(offset + 8) !== entry.compressionMethod
      || !entry.pathBuffer.equals(bytes.subarray(offset + 30, offset + 30 + localNameLength))) fail('ZIP');
    const content = await readBytes(entry.stream(), entry.uncompressedSize, signal, 'ZIP');
    if (crc32(content) !== entry.crc32) fail('ZIP');
    files.set(entry.path, content);
  }
  verifyContents(files, revision);
  return files;
}

export async function readCentralArtifact(revision, {
  fetchFn = globalThis.fetch, resolveToken = resolveGitHubToken, signal, deadline = Date.now() + 30000,
} = {}) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) fail('REVISION');
  if (signal?.aborted || !Number.isSafeInteger(deadline) || deadline <= Date.now()) fail('DEADLINE');
  const timeout = AbortSignal.timeout(Math.min(2147483647, Math.max(1, deadline - Date.now())));
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let stage = 'UNAVAILABLE';
  try {
    const token = await resolveToken({ signal: budget });
    if (!token) fail('UNAVAILABLE');
    const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` };
    const request = actionsReader(fetchFn, headers, budget);
    const artifact = await findArtifact(revision, request);
    budget.throwIfAborted();
    const redirect = await fetchFn(`${api}/artifacts/${artifact.id}/zip`, { headers, signal: budget, redirect: 'manual' });
    budget.throwIfAborted();
    const response = await fetchFn(downloadTarget(redirect), { signal: budget, redirect: 'error' });
    const length = response.headers.get('content-length');
    if (!response.ok || (length !== null && Number(length) !== artifact.size_in_bytes)) fail('BYTES');
    const bytes = await readBytes(response.body, artifact.size_in_bytes, budget, 'BYTES');
    if (digest(bytes) !== artifact.digest) fail('BYTES');
    stage = 'ZIP';
    const files = await unpack(bytes, revision, budget);
    if (budget.aborted || Date.now() >= deadline) fail('DEADLINE');
    return files;
  } catch (error) {
    if (budget.aborted || Date.now() >= deadline) fail('DEADLINE');
    if (typeof error?.code === 'string' && error.code.startsWith('CENTRAL_ARTIFACT_')) throw error;
    fail(stage);
  }
}
