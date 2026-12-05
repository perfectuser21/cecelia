import { recordCodingQaFailure } from './coding-qa-failure.js';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { isIsolatedRuntime } from '../runtime-safety.js';
import { assertManagedToonflowRoute } from './canvas-batch-source.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate, verifyGitHubCandidate } from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { TOONFLOW_QA_SEAL } from './coding-pathway-completion.js';
import { mergeProtectedToonflowCandidate } from './central-toonflow-merge.js';
import { evaluateToonflowShippingPolicy } from './central-toonflow-shipping-policy.js';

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

async function verifyWorkflowTree({ base, head }, readGitHub) {
  const pathAt = revision => `${REPOSITORY}/contents/${WORKFLOW_PATH}?ref=${revision}`;
  const verifiedFile = (file, revision) => file?.type === 'file' && file.path === WORKFLOW_PATH && SHA.test(file.sha)
    && file.url === `${API}/${pathAt(revision)}` && file.html_url === `${HOSTED}/blob/${revision}/${WORKFLOW_PATH}`;
  const [baseFile, headFile] = await Promise.all([readGitHub(pathAt(base)), readGitHub(pathAt(head))]);
  return verifiedFile(baseFile, base) && verifiedFile(headFile, head) && baseFile.sha === headFile.sha;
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
    verifyWorkflowTree(candidate, readGitHub),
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
    receiptId: payload.routing_receipt_id, actor: task.claimed_by };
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

async function advanceCandidate(pool, task, deps, readGitHub) {
  const expected = approvedCandidate(task);
  if (!expected || task.result.ship_terminal) return 'held';
  if (independentProof(task, expected, deps.publicKey)) {
    const approved = approvedMerge(task, expected, deps.publicKey);
    if (!approved) return 'held';
    // Obtain the original worker's authorization before taking the task row lock.
    // mergeCandidate then revalidates the same task, run, and candidate under that lock.
    const shipping = await deps.verifyShipping({ db: pool, task, expected, env: deps.env });
    if (!['legacy', 'explicit'].includes(shipping.mode)) return 'held';
    return mergeCandidate(pool, task, expected, approved, deps, readGitHub);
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
  readGitHub, publicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY, env = process.env,
  verifyShipping = evaluateToonflowShippingPolicy,
} = {}) {
  let cursor = null;
  return async pool => {
    if (isIsolatedRuntime(env) || !publicKey) return { evaluated: 0, started: 0, observed: 0, merged: 0, unavailable: 0 };
    const { rows } = await pool.query(`
      SELECT id, status, executor_kind, claimed_by, task_type, payload, result FROM tasks
      WHERE status = 'in_progress' AND task_type = 'codex_dev' AND executor_kind = 'external-worker'
        AND claimed_by IS NOT NULL AND payload->>'base_repo' = $1 AND payload->>'base_ref' = $2
        AND payload->'map_scope' = $3::jsonb AND result #>> '{ship_candidate,repo}' = $1
      ORDER BY CASE WHEN $4::uuid IS NULL OR id > $4::uuid THEN 0 ELSE 1 END, id
      LIMIT $5
    `, [TOONFLOW.repo, TOONFLOW.baseRef, JSON.stringify([TOONFLOW.scope]), cursor, MAX_PER_PASS]);
    if (!rows.length) return { evaluated: 0, started: 0, observed: 0, merged: 0, unavailable: 0 };
    cursor = rows.at(-1).id;
    const reader = readGitHub ?? await createGitHubReader();
    const deps = { verifyRoute, verifyPull, dispatchQa, publicKey, verifyShipping, env };
    const results = await Promise.allSettled(rows.map(task => advanceCandidate(pool, task, deps, reader)));
    return { evaluated: rows.length,
      started: results.filter(item => item.value === 'started').length,
      observed: results.filter(item => item.value === 'observed').length,
      merged: results.filter(item => item.value === 'merged').length,
      unavailable: results.filter(item => item.status === 'rejected').length };
  };
}
