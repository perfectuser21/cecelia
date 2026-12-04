import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveMachineId, resolvePrimaryWorkerId } from '../machine-registry.js';
import { directory, endpointValid, MANAGED_CODING_PROFILE, WORKSPACE_CODING_PROFILE, WORKSPACE_CODING_QA_PROFILE } from './directory.js';
import { authorize } from './store.js';
import workspacePolicy from '../../scripts/fleet-worker/workspace-manager.cjs';

const { FLEET_REPOSITORIES } = workspacePolicy;
const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';
const MAX_RECEIPT_BYTES = 4096;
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
      throw fail(response.status === 503 ? 'coding_worker_unavailable' : envelope.error);
    }
    throw fail('coding_worker_receipt_unconfirmed', true);
  }

  const { receipt, signature } = envelope ?? {};
  const isExit = action === 'inspect' && receipt?.status === 'exited';
  const validStatus = action === 'start'
    ? ['accepted', 'already_accepted'].includes(receipt?.status)
    : ['not_found', 'unknown', 'reserved', 'submitted', 'running', 'exited', 'rejected'].includes(receipt?.status);
  const expected = createHmac('sha256', token).update(JSON.stringify(receipt ?? null)).digest('hex');
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
    || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    || receipt?.schema_version !== `fleet-coding-${qa ? 'qa-' : ''}${action}/v1`
    || !validStatus
    || (isExit && !(Number.isInteger(receipt.exit_code) || receipt.exit_code === null))
    || (isExit && !(receipt.signal === null || (typeof receipt.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal))))
    || Object.keys(receipt).length !== Object.keys(identity).length + (isExit ? 4 : 2)
    || !Object.entries(identity).every(([key, value]) => receipt[key] === value)) {
    throw fail('coding_worker_receipt_unconfirmed', true);
  }
  return receipt;
}

export const submitCodingLaunch = options => callCodingWorker('start', options);
export const inspectCodingLaunch = options => callCodingWorker('inspect', options);

function requireWorkspaceCodingGrant(repo, grant) {
  if (repo === WORKSPACE_REPO && (grant?.account_id !== 'team6' || grant.profile_id !== WORKSPACE_CODING_PROFILE
    || grant.evidence_task_id != null || grant.repo_scope?.length !== 1 || grant.repo_scope[0] !== repo)) {
    throw fail('workspace_coding_grant_denied');
  }
}

export async function inspectManagedCodingRun({ pool, task_id, run_id, machine_id, repo, account_id, branch,
  token = process.env.KERNEL_FLEET_BRIDGE_TOKEN }) {
  if (machine_id !== resolvePrimaryWorkerId()) throw fail('execution_coding_worker_unavailable');
  repo = codingRepository(repo);
  return authorize(pool, {
    snapshotVersion: directory.current()?.version, machineId: machine_id, surface: 'harness',
    provider: 'codex', account: account_id, profileId: repo === WORKSPACE_REPO ? WORKSPACE_CODING_PROFILE : MANAGED_CODING_PROFILE, repo,
  }, ({ node, grant }) => {
    requireWorkspaceCodingGrant(repo, grant);
    return inspectCodingLaunch({ endpoint: node.endpoints.worker, token,
      identity: { task_id, run_id, request_nonce: randomUUID(), machine_id, repo, account_id, branch } });
  });
}

export async function dispatchCodingQa({ pool, task, candidate, action, token = process.env.KERNEL_FLEET_BRIDGE_TOKEN }) {
  const machineId = resolvePrimaryWorkerId();
  const repo = codingRepository(candidate.repo);
  const workspaceQa = repo === WORKSPACE_REPO;
  const profileId = workspaceQa ? WORKSPACE_CODING_QA_PROFILE : MANAGED_CODING_PROFILE;
  const snapshotVersion = directory.current()?.version;
  const target = directory.targets(profileId).find(entry => entry.machine === machineId && entry.provider === 'codex'
    && (!workspaceQa || entry.account === 'team6')
    && directory.matches({ machineId, surface: 'harness', provider: 'codex', account: entry.account, profileId, repo }));
  if (!target || !['start', 'inspect'].includes(action)) throw fail('execution_coding_worker_unavailable');
  const { pr, base, head, retry } = candidate;
  const seed = [task.id, task.payload?.current_run_id ?? null, task.result.ship_candidate.actor, repo, pr, base, head];
  if (retry !== undefined) seed.push(retry);
  const hash = createHash('sha256').update(JSON.stringify(seed)).digest('hex');
  const run_id = `${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`;
  return authorize(pool, {
    snapshotVersion, machineId, surface: 'harness', provider: 'codex', account: target.account, profileId, repo,
  }, ({ node }) => callCodingWorker(action, { endpoint: node.endpoints.worker, token, qa: true,
    identity: { task_id: task.id, run_id, request_nonce: randomUUID(), machine_id: machineId, repo, pr, base, head } }));
}

function codingRepository(value) {
  const slug = String(value ?? 'perfectuser21/cecelia')
    .replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
  const repo = slug.includes('/') ? slug : `perfectuser21/${slug}`;
  if (!Object.hasOwn(FLEET_REPOSITORIES, repo)) throw fail('coding_repository_unavailable');
  return repo;
}

export async function dispatchCodingLaunch({ pool, task, runId, branch, beforeStart, accountId,
  token = process.env.KERNEL_FLEET_BRIDGE_TOKEN, fetchFn = globalThis.fetch }) {
  const machineId = resolvePrimaryWorkerId();
  const payload = task.payload ?? {};
  if ((payload.machine && resolveMachineId(payload.machine) !== machineId)
    || (payload.executor && payload.executor !== 'codex')) {
    throw fail('execution_coding_worker_unavailable');
  }
  if (typeof token !== 'string' || token.length < 32) throw fail('coding_worker_unavailable');
  const repo = codingRepository(payload.base_repo ?? payload.repo);
  const profileId = repo === WORKSPACE_REPO ? WORKSPACE_CODING_PROFILE : MANAGED_CODING_PROFILE;
  const snapshotVersion = directory.current()?.version;
  const target = directory.targets(profileId).find(entry => entry.machine === machineId && entry.provider === 'codex'
    && (repo !== WORKSPACE_REPO || entry.account === 'team6')
    && (accountId === undefined || entry.account === accountId)
    && directory.matches({ machineId, surface: 'harness', provider: 'codex', account: entry.account, profileId, repo }));
  if (!target) throw fail('execution_coding_worker_unavailable');
  if (repo === WORKSPACE_REPO && payload.branch !== branch) throw fail('workspace_coding_branch_mismatch');

  return authorize(pool, {
    snapshotVersion, machineId, surface: 'harness', provider: 'codex', account: target.account, profileId, repo,
  }, async ({ node, grant }) => {
    requireWorkspaceCodingGrant(repo, grant);
    await beforeStart();
    const options = {
      endpoint: node.endpoints.worker,
      identity: {
        task_id: task.id, run_id: runId, request_nonce: randomUUID(),
        machine_id: machineId, repo, account_id: target.account, branch,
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
