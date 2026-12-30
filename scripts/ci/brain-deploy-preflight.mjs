#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const CERT_PATH = 'scripts/ci/brain-deploy-certification.json';
const CERT_SCHEMA = 'brain-deploy-certification/v1';
const CERT_POLICY = 'brain-deploy-git-tree-five-paths-v1';
const TEST_POLICY = 'brain-deploy-separate-tests-v2';
const TESTS = new Set([
  'scripts/ci/__tests__/basic-native-agent-deploy.test.mjs',
  'scripts/ci/__tests__/basic-managed-pr-resume.test.mjs',
  'scripts/ci/__tests__/basic-managed-investigation-release.test.mjs',
  'scripts/ci/__tests__/basic-concurrency.test.mjs',
]);
const DOCS = new Set(['.prd.md', '.dod.md', 'DoD.md']);
const OPS = new Set(['scripts/ops/us-vps/opc-watchdog.sh', 'scripts/ops/__tests__/watchdog/retired-brief.test.sh']);
const fail = code => { throw new Error(code); };

// All commands address immutable commits; no fetch, checkout, receipt write or deployment.
function git(repoRoot, args, timeout) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' },
  });
}
async function jsonGet(url, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'error', signal: controller.signal });
    if (!response.ok) fail('http_unavailable');
    const chunks = []; let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 1024 * 1024) { controller.abort(); fail('response_too_large'); }
      chunks.push(chunk);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('invalid_json_shape');
    return parsed;
  } catch (error) {
    if (controller.signal.aborted && error.name === 'AbortError') fail('request_timeout');
    throw error;
  } finally { clearTimeout(timer); }
}
function unsettledDetail({status, settlement, settled}) {
  if (['running', 'rolling_back'].includes(status)) return 'busy';
  if (['failed', 'rollback_failed', 'rolled_back'].includes(status)) return 'previous_failed';
  if (!['idle', 'success', 'succeeded'].includes(status)) return 'unknown';
  if (!settlement || !Object.keys(settlement).length) return 'receipt_missing';
  if (settled !== true) return 'receipt_unconfirmed';
  return null;
}

function receiptEvidence(id, receipt) {
  const {protocol, status, scope, container_id, external_services, task_count, task_sample_sha256} = receipt.business_readback;
  return {...id, outcome: receipt.outcome,
    business_readback: {protocol, status, scope, container_id, external_services, task_count, task_sample_sha256}};
}

function identity(status) {
  const receipt = status.settlement;
  if (![receipt?.git_sha, receipt?.image_id, receipt?.container_id, receipt?.deployment_id, receipt?.version]
      .every(value => typeof value === 'string')
      || receipt.outcome !== 'success' || !SHA.test(status.git_sha ?? '')
      || receipt.git_sha !== status.git_sha || !/^sha256:[a-f0-9]{64}$/.test(receipt.image_id ?? '')
      || !HEX64.test(receipt.container_id ?? '') || !UUID.test(receipt.deployment_id ?? '')
      || !VERSION.test(receipt.version ?? '') || typeof receipt.confirmed_at !== 'string'
      || !Number.isFinite(Date.parse(receipt.confirmed_at))) fail('native_unsettled');
  return {
    git_sha: receipt.git_sha, image_id: receipt.image_id, container_id: receipt.container_id,
    deployment_id: receipt.deployment_id, version: receipt.version, confirmed_at: receipt.confirmed_at,
  };
}
function verifyBusiness(business, receipt) {
  if (business?.protocol !== 'brain-release-readback/v1' || business.status !== 'passed'
      || business.scope !== 'read_only' || business.container_id !== receipt.container_id
      || business.external_services !== 'not_evaluated' || !Number.isSafeInteger(business.task_count)
      || typeof business.task_sample_sha256 !== 'string'
      || business.task_count < 0 || business.task_count > 1 || !HEX64.test(business.task_sample_sha256 ?? '')) fail('business_unverified');
}
function parseTree(bytes) {
  const entries = []; let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset), tab = bytes.indexOf(9, offset);
    if (end < 0 || tab < offset || tab >= end) fail('invalid_git_tree');
    const header = bytes.subarray(offset, tab).toString('ascii');
    const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})$/.exec(header);
    if (!match) fail('invalid_git_tree');
    const path = bytes.subarray(tab + 1, end);
    entries.push({ mode: match[1], type: match[2], oid: match[3], path, raw: bytes.subarray(offset, end + 1) });
    offset = end + 1;
  }
  return entries;
}
function projection(repoRoot, sha, timeout, testLane = false) {
  const entries = parseTree(git(repoRoot, ['ls-tree', '-rz', '--full-tree', sha], timeout));
  const textFiles = testLane ? TESTS : DOCS;
  const included = [], all = new Map(), excluded = new Set();
  for (const entry of entries) {
    const key = entry.path.toString('hex'), name = entry.path.toString('utf8');
    all.set(key, entry);
    // Byte equality prevents malformed UTF-8 paths being mistaken for policy names.
    const exact = Buffer.from(name).equals(entry.path);
    let certified = !testLane && exact && entry.type === 'blob' && OPS.has(name) && ['100644', '100755'].includes(entry.mode);
    if (exact && entry.type === 'blob' && textFiles.has(name) && entry.mode === '100644') {
      const content = git(repoRoot, ['cat-file', 'blob', entry.oid], timeout);
      try { new TextDecoder('utf-8', { fatal: true }).decode(content); certified = !content.includes(0) && (!testLane || content.length > 0); } catch { certified = false; }
    }
    if (certified) excluded.add(key); else included.push(entry.raw);
  }
  const consumer = included.filter(raw => {
    const tab = raw.indexOf(9); return !raw.subarray(tab + 1, raw.length - 1).equals(Buffer.from(CERT_PATH));
  });
  return { hash: createHash('sha256').update(Buffer.concat(included)).digest('hex'),
    consumerHash: createHash('sha256').update(Buffer.concat(consumer)).digest('hex'), all, excluded };
}
function certification(repoRoot, tree, timeout) {
  const entry = tree.all.get(Buffer.from(CERT_PATH).toString('hex'));
  if (!entry || entry.type !== 'blob' || entry.mode !== '100644') fail('certification_unavailable');
  const size = Number(git(repoRoot, ['cat-file', '-s', entry.oid], timeout).toString().trim());
  if (!Number.isSafeInteger(size) || size < 1 || size > 65536) fail('certification_unavailable');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(git(repoRoot, ['cat-file', 'blob', entry.oid], timeout))); }
  catch { fail('certification_unavailable'); }
  const separate = value?.schema === 'brain-deploy-certification/v2' && value.policy_id === TEST_POLICY;
  const keys = 'consumer_tree_sha256,policy_id,schema' + (separate ? ',test_consumer_tree_sha256' : '');
  const digest = hash => typeof hash === 'string' && HEX64.test(hash);
  if (!value || Object.keys(value).sort().join(',') !== keys || !digest(value.consumer_tree_sha256)
      || (separate ? !digest(value.test_consumer_tree_sha256)
        : value.schema !== CERT_SCHEMA || value.policy_id !== CERT_POLICY)) fail('certification_unavailable');
  return { value, oid: entry.oid };
}

// 只读提示，不能作为部署决定。只针对已提交的候选，复用发布时的路径和字节校验。
export function reviewTestDigest(repoRoot) {
  const read = (...args) => git(repoRoot, args, 10000).toString().trim();
  const head = read('rev-parse', '--verify', 'HEAD^{commit}');
  if (!SHA.test(head) || read('status', '--porcelain', '--untracked-files=normal')) fail('uncommitted');
  const tree = projection(repoRoot, head, 10000, true);
  const { value } = certification(repoRoot, tree, 10000);
  if (tree.excluded.size !== TESTS.size || !value.test_consumer_tree_sha256) fail('certification_unavailable');
  return { head, digest: tree.consumerHash, matches: tree.consumerHash === value.test_consumer_tree_sha256 };
}

async function verifyTestLane(repoRoot, report) {
  const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_JOB, GITHUB_SHA } = process.env;
  if (!report.run || GITHUB_ACTIONS !== 'true' || GITHUB_EVENT_NAME !== 'push'
      || GITHUB_REF !== 'refs/heads/main' || GITHUB_JOB !== 'brain-deploy'
      || GITHUB_SHA !== report.target_sha) fail('component_ci_unverified');
  const { directorChanged } = await import('../../packages/brain/src/lib/director-inputs.js');
  if (directorChanged(report.actual_runtime_sha, report.target_sha, repoRoot)) fail('director_inputs_changed');
  report.component_proof = 'required_scripts_tests';
}

function changedExclusions(baseline, target) {
  const result = [];
  for (const key of new Set([...baseline.all.keys(), ...target.all.keys()])) {
    const before = baseline.all.get(key), after = target.all.get(key);
    if (before?.raw.equals(after?.raw ?? Buffer.alloc(0))) continue;
    if ((!before || baseline.excluded.has(key)) && (!after || target.excluded.has(key))) {
      result.push((before ?? after).path.toString('utf8'));
    }
  }
  return result.sort();
}

function verifyOrder(repoRoot, live, target, timeout) {
  const read = (...args) => git(repoRoot, args, timeout).toString('utf8');
  if (typeof live !== 'string' || !SHA.test(live)) fail('unknown_commit');
  if (read('rev-parse', '--verify', 'HEAD^{commit}').trim() !== target) fail('head_target_mismatch');
  try {
    if (read('rev-parse', '--verify', live + '^{commit}').trim() !== live) fail('unknown_commit');
  } catch { fail('unknown_commit'); }
  try { read('merge-base', '--is-ancestor', live, target); }
  catch (error) { fail(error.status === 1 ? 'target_stale' : 'order_unknown'); }
  if (live === target) return;

  const changes = read('log', '--first-parent', '--reverse', '--format=', '--name-status', '-z',
    '--no-renames', live + '..' + target, '--', ':(glob)packages/brain/migrations/*.sql');
  if (!changes) return;
  const entries = changes.split('\0');
  const version = path => /^packages\/brain\/migrations\/(\d+_)/.exec(path)?.[1];
  let last = read('ls-tree', '-r', '--name-only', '-z', live, '--', 'packages/brain/migrations/')
    .split('\0').filter(path => path.endsWith('.sql')).map(version).filter(Boolean).sort().at(-1) ?? '';
  for (let i = 0; i < entries.length - 1; i += 2) {
    const next = version(entries[i + 1]);
    if (entries[i] !== 'A' || !next || next <= last) fail('migration_order');
    last = next;
  }
}

export async function runPreflight({ repoRoot, target, brainUrl, force = false, requestTimeoutMs = 10000, gitTimeoutMs = 10000 }) {
  const report = { schema: 'brain-deploy-preflight/v1', action: 'deploy', deploy_required: true,
    target_sha: SHA.test(target ?? '') ? target : null, actual_runtime_sha: null, observed_at: [],
    host_ops_installation: 'not_evaluated', external_services: 'not_evaluated',
    certification_status: 'unavailable' };
  const {GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT} = process.env;
  if (/^\d+$/.test(GITHUB_RUN_ID) && /^\d+$/.test(GITHUB_RUN_ATTEMPT)) {
    report.run = {id:GITHUB_RUN_ID, attempt:GITHUB_RUN_ATTEMPT};
  }
  try {
    if (!SHA.test(target ?? '')) fail('invalid_target');
    const baseUrl = new URL(brainUrl);
    if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) fail('invalid_brain_url');
    const observe = async previous => {
      const url = new URL('/api/brain/deploy/status', baseUrl);
      let status = await jsonGet(url, requestTimeoutMs);
      for (let retry = 1; retry <= 2; retry++) {
        const detail = unsettledDetail(status);
        if (detail !== 'busy' && detail !== 'receipt_missing') break;
        if (detail === 'busy') report.detail = detail;
        await delay(250 * retry);
        status = await jsonGet(url, requestTimeoutMs);
      }
      const detail = unsettledDetail(status);
      if (previous && status.git_sha !== previous.id.git_sha) fail('runtime_drift');
      if (!previous && !['busy', 'unknown'].includes(detail)) {
        verifyOrder(repoRoot, status.git_sha, target, gitTimeoutMs);
        report.order_checked_sha = status.git_sha;
      }
      const receipt = status.settlement;
      const business = receipt?.business_readback;
      if (detail === 'busy' || detail === 'previous_failed' || detail === 'unknown') {
        report.detail = detail;
        fail('native_unsettled');
      }
      if ((receipt?.git_sha && receipt.git_sha !== status.git_sha)
          || (business?.container_id && business.container_id !== receipt.container_id)) {
        report.detail = 'identity_mismatch';
        fail('native_unsettled');
      }
      report.detail = detail ?? 'identity_mismatch';
      if (detail) fail('native_unsettled');
      const id = identity(status);
      delete report.detail;
      if (previous && JSON.stringify(previous.id) !== JSON.stringify(id)) fail('runtime_drift');
      const health = await jsonGet(new URL('/api/brain/health', baseUrl), requestTimeoutMs);
      if (health.git_sha !== id.git_sha || health.version !== id.version) {
        report.detail = 'identity_mismatch';
        fail('health_unverified');
      }
      if (health.status !== 'healthy' || health.runtime?.isolated !== false
          || health.runtime?.background_automation !== true) fail('health_unverified');
      verifyBusiness(business, receipt);
      report.observed_at.push(new Date().toISOString());
      report.baseline_image_id ??= id.image_id;
      return { id, evidence: receiptEvidence(id, status.settlement) };
    };
    const first = await observe(); report.actual_runtime_sha = first.id.git_sha;
    if (force) fail('forced');
    const sameCommit = first.id.git_sha === target;
    const testLane = !sameCommit && git(repoRoot, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z',
      first.id.git_sha, target, '--', ...TESTS], gitTimeoutMs).length > 0;
    const baseline = projection(repoRoot, first.id.git_sha, gitTimeoutMs, testLane);
    const current = sameCommit ? baseline : projection(repoRoot, target, gitTimeoutMs, testLane);
    if (sameCommit) {
      report.certification_status = 'not_required';
    } else {
      const baselineCert = certification(repoRoot, baseline, gitTimeoutMs);
      const targetCert = certification(repoRoot, current, gitTimeoutMs);
      if (baselineCert.oid !== targetCert.oid) fail('certification_changed');
      const cert = targetCert.value;
      const expected = testLane ? cert.test_consumer_tree_sha256 : cert.consumer_tree_sha256;
      Object.assign(report, { certification_schema: cert.schema, certification_policy_id: cert.policy_id,
        observed_consumer_tree_sha256: current.consumerHash, baseline_consumer_tree_sha256: baseline.consumerHash,
        certification_consumer_tree_sha256: expected });
      if (!expected || baseline.consumerHash !== expected || current.consumerHash !== expected
          || (testLane && (baseline.excluded.size !== TESTS.size || current.excluded.size !== TESTS.size))) {
        report.certification_status = 'expired'; fail('certification_expired');
      }
      if (testLane) await verifyTestLane(repoRoot, report);
      report.certification_status = 'valid';
    }
    const second = await observe(first);
    if (JSON.stringify(first.evidence) !== JSON.stringify(second.evidence)) fail('runtime_drift');
    if (baseline.hash !== current.hash) fail('brain_projection_changed');
    const safeIdentity = {...first.id, confirmed_at: new Date(first.id.confirmed_at).toISOString()};
    Object.assign(report, { action: sameCommit ? 'already_current' : 'no_brain_change',
      actual_image_id: first.id.image_id,
      stages: {queue:'skipped', build:'skipped', us_import:'skipped', snapshot:'skipped', switch:'skipped', director:'not_started'},
      deploy_required: false, native_identity: safeIdentity, native_receipt: {...first.evidence, ...safeIdentity},
      baseline_tree_hash: baseline.hash, target_tree_hash: current.hash,
      certified_excluded_changed_paths: changedExclusions(baseline, current), reason: 'stable_native_proof' });
  } catch (error) {
    if (['busy', 'identity_mismatch'].includes(report.detail)
        || ['runtime_drift','target_stale','migration_order','order_unknown','unknown_commit','invalid_target','head_target_mismatch'].includes(error.message)) {
      report.action = 'rejected'; report.deploy_required = false; report.result = 'rejected';
    }
    // Do not copy subprocess output, network bodies, credentials or arbitrary paths into logs.
    const known = new Set(['component_ci_unverified','director_inputs_changed','forced','invalid_target','invalid_brain_url','head_target_mismatch','unknown_commit',
      'runtime_drift','brain_projection_changed','native_unsettled','business_unverified','health_unverified',
      'http_unavailable','response_too_large','invalid_json_shape','invalid_git_tree',
      'certification_unavailable','certification_changed','certification_expired','target_stale','migration_order','order_unknown']);
    if (error.message === 'request_timeout' || error.code === 'ETIMEDOUT') report.detail = 'timeout';
    report.reason = known.has(error.message) ? error.message : 'preflight_unavailable';
  }
  report.impact_shadow = impactShadow(repoRoot, report);
  return report;
}

function impactShadow(repoRoot, { actual_runtime_sha, target_sha, action }) {
  const fallback = { recommendation: 'full_check', inputs: ['unknown'], director: 'unknown', brain: 'unproven', host: 'unproven' };
  if (!actual_runtime_sha || action === 'rejected') return fallback;
  if (action === 'already_current') return { recommendation: 'already_current', inputs: [], director: 'unchanged', brain: 'already_current', host: 'unproven', revision_changed: false };
  try {
    const entry = fileURLToPath(new URL('./brain-impact-shadow.mjs', import.meta.url));
    const output = execFileSync(process.execPath, [entry, actual_runtime_sha, target_sha], {
      cwd: repoRoot, timeout: 3000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    return { ...JSON.parse(output), recommendation: 'full_check' };
  } catch {
    return fallback;
  }
}

function options(args) {
  const result = {};
  const keys = { '--repo-root': 'repoRoot', '--target': 'target', '--brain-url': 'brainUrl', '--output': 'output',
    '--request-timeout-ms': 'requestTimeoutMs', '--git-timeout-ms': 'gitTimeoutMs' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--force') { result.force = true; continue; }
    const key = keys[args[i]];
    if (!key || i + 1 >= args.length) fail('invalid_arguments');
    result[key] = args[++i];
  }
  for (const key of ['requestTimeoutMs', 'gitTimeoutMs']) {
    if (result[key] === undefined) continue;
    result[key] = Number(result[key]);
    if (!Number.isSafeInteger(result[key]) || result[key] < 1 || result[key] > 30000) fail('invalid_budget');
  }
  if (!result.output) fail('missing_report_path');
  result.force ||= process.env.FORCE_BRAIN_DEPLOY === '1';
  return result;
}
async function main() {
  try {
    const config = options(process.argv.slice(2));
    const report = await runPreflight(config);
    // Persist the evidence before allowing a no-deploy branch; write failures are fatal.
    await writeFile(config.output, JSON.stringify(report, null, 2) + '\n');
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `deploy_required=${report.deploy_required}\n`);
    process.stdout.write(`Brain发布预检 action=${report.action} deploy_required=${report.deploy_required} reason=${report.reason} detail=${report.detail ?? 'unknown'}\n`);
  } catch {
    process.stderr.write('Brain发布预检未能保存有效报告或输出。\n'); process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
