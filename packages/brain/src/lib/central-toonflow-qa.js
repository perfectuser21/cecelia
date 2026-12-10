import { recordCodingQaFailure } from './coding-qa-failure.js';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { authorizedToonflowPostMergeRetry, dispatchCodingQa, toonflowPostMergeRetryIdentity } from '../execution-directory/coding-worker.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { isIsolatedRuntime } from '../runtime-safety.js';
import { assertManagedToonflowRoute } from './canvas-batch-source.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate, verifyGitHubCandidate } from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { TOONFLOW_POST_MERGE_FAILURE, TOONFLOW_POST_MERGE_RECEIPT, TOONFLOW_POST_MERGE_RELAY, TOONFLOW_POST_MERGE_RETRY, TOONFLOW_QA_SEAL } from './coding-pathway-completion.js';
import { mergeProtectedToonflowCandidate, readToonflowMergedRevision } from './central-toonflow-merge.js';
import { evaluateToonflowShippingPolicy } from './central-toonflow-shipping-policy.js';
import { readToonflowPreparation } from './toonflow-preparation.js';
import { isReleaseStoragePull, matchesReleaseStorageCandidate } from './toonflow-release-storage-admission.js';
import { readCanvasStoragePolicy, RELEASE_STORAGE_SCOPE } from './canvas-storage-policy.js';
import { readCanvasStorageSource } from './canvas-storage-source.js';
import { toonflowPostMergeContext } from './toonflow-post-merge-context.js';
import { finishToonflowPostMerge, replayToonflowPostMergeRelay } from './toonflow-post-merge.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const API = 'https://api.github.com';
const HOSTED = `https://github.com/${TOONFLOW.repo}`;
const REPOSITORY = `repos/${TOONFLOW.repo}`;
const WORKFLOW_ID = 414833911;
const WORKFLOW_PATH = '.github/workflows/serverBuild.yml';
const CHECK_NAME = 'Toonflow PR regression';
const CHECK_APP = 15368;
const MAX_PER_PASS = 4;
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const positiveId = value => Number.isSafeInteger(value) && value > 0;

async function createGitHubReader() {
  const token = await resolveGitHubToken();
  return async (path, { method = 'GET', body } = {}) => {
    const [pathname, search = ''] = path.split('?');
    const url = new URL(API);
    url.pathname = pathname;
    url.search = search;
    const response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Toonflow GitHub 请求失败');
    return response.json();
  };
}

function missingPullLinks(links) {
  return links === undefined || (Array.isArray(links) && links.length === 0);
}

function validPullLinks(links, { pr, head, base }, branch) {
  if (missingPullLinks(links)) return true;
  if (!Array.isArray(links) || links.length !== 1) return false;
  const [pull] = links;
  const repoUrl = `${API}/${REPOSITORY}`;
  return pull?.number === pr && pull.url === `${repoUrl}/pulls/${pr}`
    && pull.head?.ref === branch && pull.head?.sha === head && pull.head.repo?.url === repoUrl
    && pull.base?.ref === TOONFLOW.branch && pull.base?.sha === base && pull.base.repo?.url === repoUrl;
}

async function verifyUniqueCurrentPull({ pr, head, base }, branch, readGitHub) {
  const owner = TOONFLOW.repo.split('/')[0];
  const query = new URLSearchParams({ state: 'open', base: TOONFLOW.branch, head: `${owner}:${branch}`, per_page: '2' });
  const pulls = await readGitHub(`${REPOSITORY}/pulls?${query}`);
  if (!Array.isArray(pulls) || pulls.length !== 1) return false;
  const [pull] = pulls;
  return pull?.number === pr && pull.html_url === `${HOSTED}/pull/${pr}` && pull.state === 'open'
    && pull.draft === false && pull.merged !== true
    && pull.head?.ref === branch && pull.head?.sha === head && pull.head.repo?.full_name === TOONFLOW.repo
    && pull.base?.ref === TOONFLOW.branch && pull.base?.sha === base && pull.base.repo?.full_name === TOONFLOW.repo;
}

export async function verifyWorkflowTree(candidate, branch, readGitHub) {
  const { base, head } = candidate;
  const pathAt = revision => `${REPOSITORY}/contents/${WORKFLOW_PATH}?ref=${revision}`;
  const verifiedFile = (file, revision) => file?.type === 'file' && file.path === WORKFLOW_PATH && SHA.test(file.sha)
    && file.url === `${API}/${pathAt(revision)}` && file.html_url === `${HOSTED}/blob/${revision}/${WORKFLOW_PATH}`;
  const [baseFile, headFile] = await Promise.all([readGitHub(pathAt(base)), readGitHub(pathAt(head))]);
  if (!verifiedFile(baseFile, base) || !verifiedFile(headFile, head)) return false;
  if (isReleaseStoragePull(candidate)) {
    if (!matchesReleaseStorageCandidate(candidate, branch)) return false;
    const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
    return baseFile.sha === policy.product.blobs[WORKFLOW_PATH].blob_sha && headFile.sha === policy.native_regression.blob_sha;
  }
  return baseFile.sha === headFile.sha;
}

function validNativeRun(run, candidate, branch) {
  return positiveId(run?.id) && positiveId(run.run_attempt) && run.workflow_id === WORKFLOW_ID
    && run.path === WORKFLOW_PATH && run.event === 'pull_request' && run.html_url === `${HOSTED}/actions/runs/${run.id}`
    && run.repository?.full_name === TOONFLOW.repo && run.head_repository?.full_name === TOONFLOW.repo
    && run.head_sha === candidate.head && run.head_branch === branch && run.status === 'completed' && run.conclusion === 'success'
    && validPullLinks(run.pull_requests, candidate, branch);
}

async function latestNativeRun(candidate, branch, readGitHub) {
  const query = new URLSearchParams({ head_sha: candidate.head, branch, event: 'pull_request', per_page: '1' });
  return (await readGitHub(`${REPOSITORY}/actions/workflows/${WORKFLOW_ID}/runs?${query}`))?.workflow_runs?.[0];
}

function sameNativeRun(current, previous, candidate, branch) {
  return validNativeRun(current, candidate, branch) && current.id === previous.id
    && current.run_attempt === previous.run_attempt;
}

export async function verifyToonflowNativeRegression(candidate, branch, readGitHub) {
  const run = await latestNativeRun(candidate, branch, readGitHub);
  if (!validNativeRun(run, candidate, branch)) return false;
  const report = await readGitHub(`${REPOSITORY}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!Array.isArray(report?.jobs) || report.total_count !== report.jobs.length) return false;
  const jobs = report.jobs.filter(job => job.name === CHECK_NAME);
  const job = jobs[0];
  if (jobs.length !== 1 || !positiveId(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt
    || job.head_sha !== candidate.head || job.status !== 'completed' || job.conclusion !== 'success'
    || job.html_url !== `${run.html_url}/job/${job.id}`
    || job.check_run_url !== `${API}/${REPOSITORY}/check-runs/${job.id}`) return false;

  const [check, current, trustedWorkflow] = await Promise.all([
    readGitHub(`${REPOSITORY}/check-runs/${job.id}`),
    latestNativeRun(candidate, branch, readGitHub),
    verifyWorkflowTree(candidate, branch, readGitHub),
  ]);
  if (!trustedWorkflow || check?.id !== job.id || check.name !== CHECK_NAME || check.head_sha !== candidate.head
    || check.app?.id !== CHECK_APP || check.status !== 'completed' || check.conclusion !== 'success'
    || check.details_url !== job.html_url || check.html_url !== job.html_url
    || !validPullLinks(check.pull_requests, candidate, branch) || !sameNativeRun(current, run, candidate, branch)) return false;

  // GitHub can omit workflow-run pull_requests even when the PR is in the same repository.
  if ([run, current].some(item => missingPullLinks(item.pull_requests))
    && !await verifyUniqueCurrentPull(candidate, branch, readGitHub)) return false;
  return run;
}

function approvedCandidate(task) {
  const { payload, result } = task;
  const receipt = result?.ship_candidate;
  if (task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker' || task.status !== 'in_progress'
    || !matchesToonflowCodingPayload(payload) || payload.work_kind !== 'coding_mutation'
    || !UUID.test(task.id) || !UUID.test(payload.current_run_id)
    || !UUID.test(payload.routing_receipt_id) || typeof task.claimed_by !== 'string' || !task.claimed_by.trim()
    || receipt?.actor !== task.claimed_by || !positiveId(receipt?.pr_number) || !SHA.test(receipt?.head_sha)
    || receipt.head_sha === payload.base_sha) return null;
  const pr = receipt.pr_number;
  const candidate = { repo: TOONFLOW.repo, pr, base: payload.base_sha, head: receipt.head_sha,
    url: `https://github.com/${TOONFLOW.repo}/pull/${pr}` };
  const verification = verifyCodingMergeCandidate(task, candidate);
  if (!verification) return null;
  return { candidate, verification, branch: payload.branch, runId: payload.current_run_id,
    receiptId: payload.routing_receipt_id, actor: task.claimed_by, preparation: readToonflowPreparation(task) };
}

function independentProof(task, expected, publicKey) {
  return readIndependentE2E(task, expected.candidate, publicKey, expected.verification.pending_criteria);
}

function approvedMerge(task, expected, publicKey) {
  const proof = independentProof(task, expected, publicKey);
  const { repo, url, base, head } = expected.candidate;
  const signature = task.result.independent_e2e?.signature;
  const seal = task.result[TOONFLOW_QA_SEAL];
  if (task.result.ship_terminal || proof?.verdict !== 'PASS'
    || !isDeepStrictEqual(seal, { task_id: task.id, repo, pr_url: url, base, head,
      run_id: expected.runId, signature })) return null;
  return { signature, qaRunId: proof.qa_run_id };
}

async function currentCandidate(db, task, expected, { verifyRoute }, { lock = false } = {}) {
  const rows = await findCodingMergeCandidates(db, expected.candidate, true, { lock });
  if (rows.length !== 1 || rows[0].id !== task.id) return null;
  const current = rows[0];
  const actual = approvedCandidate(current);
  if (!actual || !isDeepStrictEqual(actual, expected)) return null;
  await verifyRoute(db, current);
  if (isReleaseStoragePull(actual.candidate)) {
    if (!matchesReleaseStorageCandidate(actual.candidate, actual.branch)) return null;
    await readCanvasStorageSource(db, RELEASE_STORAGE_SCOPE, undefined, { lock });
  }
  return current;
}

async function mergeCandidate(pool, task, expected, approved, deps, readGitHub) {
  const { candidate, branch } = expected;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const current = await currentCandidate(db, task, expected, deps, { lock: true });
    let result = 'held';
    if (current && isDeepStrictEqual(approvedMerge(current, expected, deps.publicKey), approved)) {
      const verifyNative = () => verifyToonflowNativeRegression(candidate, branch, readGitHub);
      const nativeIsCurrent = async run =>
        sameNativeRun(await latestNativeRun(candidate, branch, readGitHub), run, candidate, branch);
      result = await mergeProtectedToonflowCandidate(candidate, branch, readGitHub, { approved, verifyNative, nativeIsCurrent });
    }
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

function pendingPostMerge(task, publicKey, options) {
  if (task?.result?.[TOONFLOW_POST_MERGE_RECEIPT] || task?.result?.coding_pathway_verification) return null;
  return toonflowPostMergeContext(task, publicKey, options);
}

async function writePostMergeState(pool, task, patch) {
  const { rows: [updated] } = await pool.query(
    `UPDATE tasks SET result = result || $2::jsonb, updated_at = NOW()
      WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3
        AND executor_kind = 'external-worker' AND task_type = 'codex_dev'
        AND payload = $4::jsonb AND result = $5::jsonb RETURNING id, result`,
    [task.id, JSON.stringify(patch), task.claimed_by, JSON.stringify(task.payload), JSON.stringify(task.result)],
  );
  return updated?.id === task.id && Object.entries(patch)
    .every(([key, value]) => isDeepStrictEqual(updated.result?.[key], value));
}

async function recordPostMergeFailure(pool, task, candidate, run, retry) {
  const interruption = run.status === 'exited' && run.exit_code === null && run.signal === null
    && run.interruption === 'supervisor_lost';
  const identity = toonflowPostMergeRetryIdentity(task, candidate);
  const failure = { ...identity, code: run.exit_code === 78 ? 'TOONFLOW_POST_MERGE_CASE_MISSING' : 'TOONFLOW_POST_MERGE_RUN_FAILED',
    status: run.status, run_id: run.run_id, exit_code: run.exit_code ?? null, signal: run.signal ?? null,
    ...(interruption && { interruption: 'supervisor_lost' }) };
  if (retry) {
    const stored = task.result[TOONFLOW_POST_MERGE_RETRY];
    if (stored?.failure) return;
    await writePostMergeState(pool, task, { [TOONFLOW_POST_MERGE_RETRY]: { ...stored, failure } });
    return;
  }
  if (task.result[TOONFLOW_POST_MERGE_FAILURE]) return;
  const patch = { [TOONFLOW_POST_MERGE_FAILURE]: failure };
  if (interruption && UUID.test(run.run_id ?? '')) {
    patch[TOONFLOW_POST_MERGE_RETRY] = { ...identity, attempt: 1, failed_run_id: run.run_id };
  }
  await writePostMergeState(pool, task, patch);
}

async function advancePostMerge(pool, task, expected, deps, readGitHub) {
  const context = pendingPostMerge(task, deps.publicKey, { requireTerminal: false });
  if (!context) return 'held';
  const { candidate, branch } = expected;
  const readMerge = () => readToonflowMergedRevision(context.identity, branch, readGitHub, context.mergeSha);
  const observed = await readMerge();
  if (!observed) return 'held';

  let current = await currentCandidate(pool, task, expected, deps);
  if (!current) return 'held';
  let currentContext = pendingPostMerge(current, deps.publicKey, { requireTerminal: false });
  if (!currentContext || !isDeepStrictEqual(currentContext.binding, context.binding)
    || (currentContext.mergeSha && observed.merge_sha !== currentContext.mergeSha)) return 'held';
  if (!current.result.ship_terminal) {
    const terminal = { schema_version: 1, task_id: current.id, actor: current.claimed_by, repo: candidate.repo,
      pr_number: candidate.pr, pr_url: candidate.url, head_sha: candidate.head, pr_state: 'MERGED',
      merge_sha: observed.merge_sha, pending_criteria: currentContext.pending };
    if (!await writePostMergeState(pool, current, { ship_terminal: terminal })) return 'held';
    current = await currentCandidate(pool, task, expected, deps);
    currentContext = pendingPostMerge(current, deps.publicKey);
    if (!currentContext || currentContext.mergeSha !== observed.merge_sha
      || !isDeepStrictEqual(currentContext.binding, context.binding)) return 'held';
  }

  const dispatchCandidate = { ...candidate, phase: 'post-merge', ...observed };
  const retry = current.result[TOONFLOW_POST_MERGE_RETRY];
  if (retry) {
    if (!authorizedToonflowPostMergeRetry(current, dispatchCandidate) || retry.failure) return 'held';
    dispatchCandidate.retry = '1';
  } else if (current.result[TOONFLOW_POST_MERGE_FAILURE]) {
    return 'observed';
  }
  const run = await deps.dispatchQa({ pool, task: current, candidate: dispatchCandidate, action: 'inspect' });
  if (run.status !== 'not_found') {
    if ((run.status === 'exited' && run.exit_code !== 0) || run.status === 'rejected') {
      await recordPostMergeFailure(pool, current, dispatchCandidate, run, retry);
    }
    return 'observed';
  }
  if (!isDeepStrictEqual(await readMerge(), observed)) return 'held';
  const ready = await currentCandidate(pool, task, expected, deps);
  if (!isDeepStrictEqual(pendingPostMerge(ready, deps.publicKey), currentContext)
    || !isDeepStrictEqual(ready.result[TOONFLOW_POST_MERGE_RETRY], retry)
    || !isDeepStrictEqual(ready.result[TOONFLOW_POST_MERGE_FAILURE], current.result[TOONFLOW_POST_MERGE_FAILURE])) return 'held';
  await deps.dispatchQa({ pool, task: ready, candidate: dispatchCandidate, action: 'start' });
  return 'started';
}

async function advanceCandidate(pool, task, deps, readGitHub) {
  if (task.status === 'completed' && task.result?.[TOONFLOW_POST_MERGE_RELAY]?.state === 'pending') {
    return await replayToonflowPostMergeRelay({ pool, taskId: task.id, publicKey: deps.publicKey, readGitHub,
      afterCompletion: deps.afterCompletion }) ? 'observed' : 'held';
  }
  const expected = approvedCandidate(task);
  if (!expected) return 'held';
  if (task.result[TOONFLOW_POST_MERGE_RECEIPT]) {
    const current = await currentCandidate(pool, task, expected, deps);
    return current && await finishToonflowPostMerge({ pool, task: current, publicKey: deps.publicKey,
      readGitHub }) ? 'observed' : 'held';
  }
  if (task.result.ship_terminal) return advancePostMerge(pool, task, expected, deps, readGitHub);
  if (independentProof(task, expected, deps.publicKey)) {
    const approved = approvedMerge(task, expected, deps.publicKey);
    if (!approved) return 'held';
    // Check the worker before locking the task; mergeCandidate rechecks the exact candidate under the lock.
    const shipping = await deps.verifyShipping({ db: pool, task, expected, env: deps.env });
    if (!['legacy', 'explicit'].includes(shipping.mode)) {
      return advancePostMerge(pool, task, expected, deps, readGitHub);
    }
    const outcome = await mergeCandidate(pool, task, expected, approved, deps, readGitHub);
    if (outcome !== 'observed') return outcome;
    const postMerge = await advancePostMerge(pool, task, expected, deps, readGitHub);
    return postMerge === 'held' ? outcome : postMerge;
  }

  const { candidate, branch } = expected;
  // The worker launch is bound by its HMAC and deterministic original task/run identity.
  // Read back the original candidate before inspecting and again immediately before start.
  const approved = await currentCandidate(pool, task, expected, deps);
  if (!approved || approved.result.ship_terminal || independentProof(approved, expected, deps.publicKey)) return 'held';
  const [verifiedPull, verifiedCi] = await Promise.all([
    deps.verifyPull(candidate, candidate.base, branch), verifyToonflowNativeRegression(candidate, branch, readGitHub),
  ]);
  if (!verifiedPull || !verifiedCi) return 'held';
  const observed = await deps.dispatchQa({ pool, task: approved, candidate, action: 'inspect' });
  if (observed.status !== 'not_found') {
    await recordCodingQaFailure(pool, approved, candidate, observed);
    return 'observed';
  }
  const [currentPull, currentCi] = await Promise.all([
    deps.verifyPull(candidate, candidate.base, branch), latestNativeRun(candidate, branch, readGitHub),
  ]);
  if (!currentPull || !sameNativeRun(currentCi, verifiedCi, candidate, branch)
    || (missingPullLinks(currentCi.pull_requests) && !await verifyUniqueCurrentPull(candidate, branch, readGitHub))) return 'held';
  const current = await currentCandidate(pool, task, expected, deps);
  if (!current || current.result.ship_terminal || independentProof(current, expected, deps.publicKey)) return 'held';
  await deps.dispatchQa({ pool, task: current, candidate, action: 'start' });
  return 'started';
}

export function createCentralToonflowQaJob({
  verifyRoute = assertManagedToonflowRoute, verifyPull = verifyGitHubCandidate, dispatchQa = dispatchCodingQa,
  readGitHub, afterCompletion, publicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY, env = process.env,
  verifyShipping = evaluateToonflowShippingPolicy,
} = {}) {
  let cursor = null;
  return async pool => {
    if (isIsolatedRuntime(env) || !publicKey) return { evaluated: 0, started: 0, observed: 0, merged: 0, unavailable: 0 };
    const { rows } = await pool.query(`
      SELECT id, status, executor_kind, claimed_by, task_type, description, payload, result FROM tasks
      WHERE task_type = 'codex_dev' AND executor_kind = 'external-worker'
        AND ((status = 'in_progress' AND claimed_by IS NOT NULL)
          OR (status = 'completed' AND result #>> '{${TOONFLOW_POST_MERGE_RELAY},state}' = 'pending'))
        AND payload->>'base_repo' = $1 AND payload->>'base_ref' = $2
        AND payload->'map_scope' = $3::jsonb AND result #>> '{ship_candidate,repo}' = $1
      ORDER BY CASE WHEN $4::uuid IS NULL OR id > $4::uuid THEN 0 ELSE 1 END, id
      LIMIT $5
    `, [TOONFLOW.repo, TOONFLOW.baseRef, JSON.stringify([TOONFLOW.scope]), cursor, MAX_PER_PASS]);
    if (!rows.length) return { evaluated: 0, started: 0, observed: 0, merged: 0, unavailable: 0 };
    cursor = rows.at(-1).id;
    const reader = readGitHub ?? await createGitHubReader();
    const deps = { verifyRoute, verifyPull, dispatchQa, publicKey, verifyShipping, env, afterCompletion };
    const results = await Promise.allSettled(rows.map(task => advanceCandidate(pool, task, deps, reader)));
    return { evaluated: rows.length,
      started: results.filter(item => item.value === 'started').length,
      observed: results.filter(item => item.value === 'observed').length,
      merged: results.filter(item => item.value === 'merged').length,
      unavailable: results.filter(item => item.status === 'rejected').length };
  };
}
