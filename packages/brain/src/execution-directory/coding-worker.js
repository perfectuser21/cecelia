import { hasScopedManagedCodingAuthority, requestsScopedFleetCoding } from '../lib/managed-project-dispatch.js';
import authorContract from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { assertManagedToonflowRoute } from '../lib/canvas-batch-source.js';
import { TOONFLOW_POST_MERGE_FAILURE, TOONFLOW_POST_MERGE_RETRY } from '../lib/coding-pathway-completion.js';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveMachineId, resolvePrimaryWorkerId } from '../machine-registry.js';
import { directory, endpointValid, MANAGED_CODING_PROFILE, WORKSPACE_CODING_PROFILE, WORKSPACE_CODING_QA_PROFILE } from './directory.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants, registeredProfile, isExactRegisteredGrant } from './registered-coding-repository.js';
import { authorize } from './store.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { assertHeadedQaRoute } from '../lib/dispatch-receipt-authority.js';

const { TOONFLOW, WORKSPACE_REPO, codingBaseBranch, matchesToonflowCodingPayload } = managedRepositories;
const MAX_RECEIPT_BYTES = 4096;
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REJECTED = Object.freeze({
  400: 'coding_identity_invalid',
  401: 'unauthorized',
  405: 'method_not_allowed',
  429: 'worker_draining',
  503: 'coding_runner_unavailable',
});

const fail = (code, dispatchUncertain = false) => Object.assign(new Error(code), { dispatchUncertain });

async function readEnvelope(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_RECEIPT_BYTES) throw fail('coding_worker_receipt_unconfirmed', true);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function callCodingWorker(action, { endpoint, identity, token, fetchFn = globalThis.fetch, qa = false }) {
  if (!endpointValid(endpoint) || typeof token !== 'string' || token.length < 32) {
    throw fail('coding_worker_unavailable');
  }
  const url = new URL(`/coding/${qa ? 'qa' : 'runs'}/${action}`, endpoint).href;
  let response, envelope;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(identity),
      signal: AbortSignal.timeout(action === 'start' ? 15000 : 5000),
      redirect: 'error',
    });
    envelope = await readEnvelope(response);
  } catch {
    throw fail('coding_worker_receipt_unconfirmed', true);
  }
  if (response.status !== (action === 'start' ? 202 : 200)) {
    if (REJECTED[response.status] && envelope?.error === REJECTED[response.status]) {
      const error = fail(response.status === 503 ? 'coding_worker_unavailable' : envelope.error);
      if (action === 'start' && !qa && [429, 503].includes(response.status) && Object.keys(envelope).length === 1) {
        error.workerRejectedBeforeSpawn = true;
      }
      throw error;
    }
    throw fail('coding_worker_receipt_unconfirmed', true);
  }

  const { receipt, signature } = envelope ?? {};
  const isExit = action === 'inspect' && receipt?.status === 'exited';
  const hasInterruption = receipt?.interruption !== undefined;
  const hasAuthorFeedback = receipt?.author_feedback !== undefined;
  const validAuthorFeedback = hasAuthorFeedback && qa && action === 'inspect'
    && authorContract.feedbackMatchesState(identity,receipt.author_feedback,receipt.status,receipt.exit_code);
  const hasAuthorOutcome = receipt?.author_outcome !== undefined;
  const validAuthorOutcome = hasAuthorOutcome && qa && identity.phase === 'case-author' && isExit
    && authorContract.validAuthorOutcome(receipt.exit_code, receipt.signal, receipt.author_outcome);
  const validInterruption = qa && identity.phase === 'post-merge' && isExit
    && receipt.interruption === 'supervisor_lost' && receipt.exit_code === null && receipt.signal === null;
  const validStatus = action === 'shipping' ? receipt?.status === 'requested' : action === 'start'
    ? ['accepted', 'already_accepted'].includes(receipt?.status)
    : ['not_found', 'unknown', 'reserved', 'submitted', 'running', 'exited', 'rejected'].includes(receipt?.status);
  const expected = createHmac('sha256', token).update(JSON.stringify(receipt ?? null)).digest('hex');
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
    || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    || receipt?.schema_version !== `fleet-coding-${qa ? 'qa-' : ''}${action}/v1`
    || !validStatus
    || (isExit && !(Number.isInteger(receipt.exit_code) || receipt.exit_code === null))
    || (isExit && !(receipt.signal === null || (typeof receipt.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal))))
    || (hasInterruption && !validInterruption) || (hasAuthorOutcome && !validAuthorOutcome) || (hasAuthorFeedback && !validAuthorFeedback)
    || Object.keys(receipt).length !== Object.keys(identity).length + (isExit ? 4 : 2) + Number(hasInterruption) + Number(hasAuthorOutcome) + Number(hasAuthorFeedback)
    || !Object.entries(identity).every(([key, value]) => receipt[key] === value)) {
    throw fail('coding_worker_receipt_unconfirmed', true);
  }
  return receipt;
}

export const submitCodingLaunch = options => callCodingWorker('start', options);
export const inspectCodingLaunch = options => callCodingWorker('inspect', options);

const repoGrants = new Map([
  [WORKSPACE_REPO, { coding: WORKSPACE_CODING_PROFILE, qa: WORKSPACE_CODING_QA_PROFILE }],
  [TOONFLOW.repo, { coding: TOONFLOW.codingProfile, qa: TOONFLOW.qaProfile }],
]);
const profileFor = (repo, lane) => repoGrants.get(repo)?.[lane] ?? registeredProfile(repo, lane) ?? MANAGED_CODING_PROFILE;

function requireScopedGrant(repo, grant, lane) {
  if (registeredProfile(repo,lane)) {
    if (!isExactRegisteredGrant(grant,repo,lane)) throw fail('registered_coding_grant_denied');
    return;
  }
  if ((!repoGrants.has(repo) || (repo === WORKSPACE_REPO && lane === 'qa'))) return;
  if (grant?.account_id !== 'team6' || grant.profile_id !== profileFor(repo, lane)
    || grant.evidence_task_id != null || grant.repo_scope?.length !== 1 || grant.repo_scope[0] !== repo) {
    throw fail(repo === TOONFLOW.repo ? 'toonflow_coding_grant_denied' : 'workspace_coding_grant_denied');
  }
}

export async function inspectManagedCodingRun({ pool, task_id, run_id, machine_id, repo, account_id, branch,
  token = process.env.KERNEL_FLEET_BRIDGE_TOKEN }) {
  if (machine_id !== resolvePrimaryWorkerId()) throw fail('execution_coding_worker_unavailable');
  repo = codingRepository(repo);
  return authorize(pool, {
    snapshotVersion: directory.current()?.version, machineId: machine_id, surface: 'harness',
    provider: 'codex', account: account_id, profileId: profileFor(repo, 'coding'), repo,
  }, ({ node, grant }) => {
    requireScopedGrant(repo, grant, 'coding');
    return inspectCodingLaunch({ endpoint: node.endpoints.worker, token,
      identity: { task_id, run_id, request_nonce: randomUUID(), machine_id, repo, account_id, branch } });
  });
}

export function toonflowPostMergeRetryIdentity(task, candidate) {
  const { repo, pr, base, head, merge_sha, merge_tree } = candidate;
  return { task_id: task.id, development_run_id: task.payload.current_run_id, repo, pr, base, head, merge_sha, merge_tree };
}

export function authorizedToonflowPostMergeRetry(task, candidate) {
  const original = task.result?.[TOONFLOW_POST_MERGE_FAILURE];
  const retry = task.result?.[TOONFLOW_POST_MERGE_RETRY];
  const identity = toonflowPostMergeRetryIdentity(task, candidate);
  return retry?.attempt === 1 && retry.failed_run_id === original?.run_id && UUID.test(retry.failed_run_id ?? '')
    && original.status === 'exited' && original.exit_code === null && original.signal === null && original.interruption === 'supervisor_lost'
    && Object.entries(identity).every(([key, value]) => retry[key] === value && original[key] === value);
}

export async function authorizeToonflowRecoveryQaWorker(db, worker, operation) {
  const machineId = resolvePrimaryWorkerId();
  if (worker?.machine_id !== machineId || machineId !== 'us-mac-m4'
    || worker.account_id !== 'team6' || worker.profile_id !== TOONFLOW.qaProfile) return false;
  return authorize(db, {
    snapshotVersion: directory.current()?.version, machineId, surface: 'harness',
    provider: 'codex', account: worker.account_id, profileId: TOONFLOW.qaProfile, repo: TOONFLOW.repo,
  }, ({ grant }, client) => {
    requireScopedGrant(TOONFLOW.repo, grant, 'qa');
    return operation(client);
  });
}

export async function dispatchCodingQa({ pool, task, candidate, action, token = process.env.KERNEL_FLEET_BRIDGE_TOKEN }) {
  const machineId = resolvePrimaryWorkerId();
  const repo = codingRepository(candidate.repo);
  const profileId = profileFor(repo, 'qa');
  if (repo === TOONFLOW.repo && (!matchesToonflowCodingPayload(task.payload) || task.payload.base_sha !== candidate.base)) {
    throw fail('toonflow_coding_identity_mismatch');
  }
  const snapshotVersion = directory.current()?.version;
  const target = directory.targets(profileId).find(entry => entry.machine === machineId && entry.provider === 'codex'
    && ((!repoGrants.has(repo) && !registeredProfile(repo,'coding')) || entry.account === 'team6')
    && directory.matches({ machineId, surface: 'harness', provider: 'codex', account: entry.account, profileId, repo }));
  if (!target || !['start', 'inspect'].includes(action)) throw fail('execution_coding_worker_unavailable');
  const { pr, base, head, retry, phase, merge_sha, merge_tree } = candidate;
  const shipped = task.result?.ship_candidate;
  const terminal = task.result?.ship_terminal;
  let postMerge = {}, authorRun;
  if (phase === 'case-author') {
    const binding = authorContract.authorBinding(task);
    authorRun = authorContract.authorRunId(task,binding,candidate.author_attempt);
    if (!authorRun || candidate.author_task_id !== binding.author_task_id || candidate.failed_qa_run_id !== binding.failed_qa_run_id
      || candidate.criteria_sha256 !== binding.criteria_sha256 || binding.repo !== repo || binding.pr !== pr
      || binding.base !== base || binding.head !== head || retry !== undefined) throw fail('registered_qa_author_mismatch');
    postMerge = { phase, author_task_id:binding.author_task_id, failed_qa_run_id:binding.failed_qa_run_id };
  } else if (phase !== undefined || merge_sha !== undefined || merge_tree !== undefined) {
    if (phase !== 'post-merge' || repo !== TOONFLOW.repo || task.task_type !== 'codex_dev'
      || task.status !== 'in_progress' || task.executor_kind !== 'external-worker'
      || (retry !== undefined && (retry !== '1' || !authorizedToonflowPostMergeRetry(task, candidate)))
      || (action === 'start' && task.result?.[TOONFLOW_POST_MERGE_RETRY]
        && (retry === undefined || task.result[TOONFLOW_POST_MERGE_RETRY].failure))
      || shipped?.head_sha !== head || shipped.repo !== repo || shipped.pr_number !== pr
      || terminal?.pr_state !== 'MERGED' || terminal.pr_number !== pr || terminal.head_sha !== head
      || terminal.merge_sha !== merge_sha || !terminal.pending_criteria?.length
      || task.result.toonflow_post_merge_verification || task.result.coding_pathway_verification
      || !SHA.test(merge_sha ?? '') || !SHA.test(merge_tree ?? '') || merge_sha === base || merge_sha === head) {
      throw fail('toonflow_post_merge_identity_mismatch');
    }
    postMerge = { phase, merge_sha, merge_tree };
  }
  const { authority_digest } = candidate;
  if (authority_digest !== undefined && (repo !== authorContract.CECELIA_REPO || phase !== undefined
    || typeof authority_digest !== 'string' || !/^[a-f0-9]{64}$/.test(authority_digest))) throw fail('coding_authority_invalid');
  const seed = [task.id, task.payload?.current_run_id ?? null, shipped.actor, repo, pr, base, head];
  const registered = registeredProfile(repo,'qa');
  const headed = repo === authorContract.headedRepo(task)
    && authorContract.headedAuthorTask(task);
  const bound = registered || headed;
  const criteriaHash = bound && authorContract.criteriaDigest(task.result?.coding_pathway_selection?.acceptance);
  if (bound && !criteriaHash) throw fail(registered ? 'registered_coding_identity_mismatch' : 'headed_qa_identity_mismatch');
  if (authority_digest !== undefined) seed.push(authority_digest);
  if (bound) seed.push(criteriaHash);
  if (phase === 'post-merge') seed.push(phase, merge_sha);
  if (retry !== undefined) seed.push(retry);
  const run_id = authorRun ?? authorContract.qaRunId(seed);
  return authorize(pool, {
    snapshotVersion, machineId, surface: 'harness', provider: 'codex', account: target.account, profileId, repo,
  }, async ({ node, grant }, db) => {
    requireScopedGrant(repo, grant, 'qa');
    if (registered) {
      if (task.payload?.base_sha !== base || !UUID.test(task.payload.current_run_id ?? '') || task.payload.current_run_id === run_id) {
        throw fail('registered_coding_identity_mismatch');
      }
      await assertRegisteredCodingRoute(db,task,repo);
    } else if (headed) {
      await assertHeadedQaRoute(db, task);
    }
    return callCodingWorker(action, { endpoint: node.endpoints.worker, token, qa: true,
      identity: { task_id: task.id, run_id, request_nonce: randomUUID(), machine_id: machineId, repo, pr, base, head,
        ...(authority_digest && { authority_digest }),
        ...(bound && {development_run_id:task.payload.current_run_id ?? null,criteria_sha256:criteriaHash}), ...postMerge } });
  });
}

function codingRepository(value) {
  const slug = String(value ?? 'perfectuser21/cecelia')
    .replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
  const repo = slug.includes('/') ? slug : `perfectuser21/${slug}`;
  if (!codingBaseBranch(repo) && !hasRegisteredGrants(repo)) throw fail('coding_repository_unavailable');
  return repo;
}

export async function withManagedCodingAuthority({ pool, task, branch, accountId, starting = false,
  token = process.env.KERNEL_FLEET_BRIDGE_TOKEN }, operation) {
  const machineId = resolvePrimaryWorkerId();
  const payload = task.payload ?? {};
  if (starting) {
    const rejection = managedRepositories.managedRuntimeFailure(payload);
    if (rejection) throw fail(rejection.reason);
  }
  if ((payload.machine && resolveMachineId(payload.machine) !== machineId)
    || (payload.executor && payload.executor !== 'codex')) {
    throw fail('execution_coding_worker_unavailable');
  }
  if (typeof token !== 'string' || token.length < 32) throw fail('coding_worker_unavailable');
  const repo = codingRepository(payload.base_repo ?? payload.repo);
  const profileId = profileFor(repo, 'coding');
  const snapshotVersion = directory.current()?.version;
  const target = directory.targets(profileId).find(entry => entry.machine === machineId && entry.provider === 'codex'
    && ((!repoGrants.has(repo) && !registeredProfile(repo,'coding')) || entry.account === 'team6')
    && (accountId === undefined || entry.account === accountId)
    && directory.matches({ machineId, surface: 'harness', provider: 'codex', account: entry.account, profileId, repo }));
  if (!target) throw fail('execution_coding_worker_unavailable');
  if (repo === WORKSPACE_REPO && payload.branch !== branch) throw fail('workspace_coding_branch_mismatch');
  if (repo === TOONFLOW.repo && (task.task_type !== 'codex_dev'
    || !matchesToonflowCodingPayload(payload) || payload.branch !== branch)) throw fail('toonflow_coding_identity_mismatch');

  return authorize(pool, {
    snapshotVersion, machineId, surface: 'harness', provider: 'codex', account: target.account, profileId, repo,
  }, async (authority, db) => {
    requireScopedGrant(repo, authority.grant, 'coding');
    if (repo === TOONFLOW.repo) await assertManagedToonflowRoute(db, task);
    if (starting && requestsScopedFleetCoding(task)) {
      if (repo !== payload.base_repo || payload.branch !== branch || !await hasScopedManagedCodingAuthority(db, task)) {
        throw fail('managed_coding_authority_unavailable');
      }
    } else if (registeredProfile(repo, 'coding')) {
      if (payload.branch !== branch) throw fail('registered_coding_identity_mismatch');
      await assertRegisteredCodingRoute(db, task, repo);
    }
    return operation({ ...authority, machineId, repo, accountId: target.account }, db);
  });
}

// Read-only transport. The caller must preserve the locked candidate and verify native CI and QA
// separately before doing anything with this request.
async function inspectManagedShipping(expectedRepo, { pool, task, token = process.env.KERNEL_FLEET_BRIDGE_TOKEN,
  fetchFn = globalThis.fetch }) {
  const payload = task.payload ?? {};
  const candidate = task.result?.ship_candidate;
  const validPayload = expectedRepo === TOONFLOW.repo ? matchesToonflowCodingPayload(payload)
    : payload.base_repo === WORKSPACE_REPO && payload.repo === 'zenithjoy-workspace'
      && (payload.base_ref == null || payload.base_ref === 'refs/heads/main');
  if (task.status !== 'in_progress' || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !validPayload || candidate?.repo !== expectedRepo || candidate.task_id !== task.id || candidate.actor !== task.claimed_by) {
    throw fail(expectedRepo === TOONFLOW.repo ? 'toonflow_coding_identity_mismatch' : 'workspace_coding_identity_mismatch');
  }
  const { branch, current_run_id: run_id, base_sha: base } = payload;
  const { pr_number: pr, head_sha: head } = candidate;
  return withManagedCodingAuthority({ pool, task, branch, token }, ({ node, machineId, repo, accountId }) =>
    callCodingWorker('shipping', { endpoint: node.endpoints.worker, token, fetchFn,
      identity: { task_id: task.id, run_id, request_nonce: randomUUID(), machine_id: machineId,
        repo, account_id: accountId, branch, pr, head, base } }));
}

export const inspectManagedToonflowShipping = options => inspectManagedShipping(TOONFLOW.repo, options);
export const inspectManagedWorkspaceShipping = options => inspectManagedShipping(WORKSPACE_REPO, options);

export async function dispatchCodingLaunch({ pool, task, runId, branch, beforeStart, accountId,
  token = process.env.KERNEL_FLEET_BRIDGE_TOKEN, fetchFn = globalThis.fetch }) {
  return withManagedCodingAuthority({ pool, task, branch, accountId, token, starting: true }, async ({ node, machineId, repo, accountId }) => {
    await beforeStart();
    const options = {
      endpoint: node.endpoints.worker,
      identity: {
        task_id: task.id, run_id: runId, request_nonce: randomUUID(),
        machine_id: machineId, repo, account_id: accountId, branch,
      },
      token, fetchFn,
    };
    try {
      return await submitCodingLaunch(options);
    } catch (error) {
      if (!error.dispatchUncertain) throw error;
      try {
        const observed = await inspectCodingLaunch({
          ...options, identity: { ...options.identity, request_nonce: randomUUID() },
        });
        if (['submitted', 'running', 'exited'].includes(observed.status)) return observed;
      } catch {
        // A lost inspect reply has no authority to create a new run.
      }
      throw error;
    }
  });
}
