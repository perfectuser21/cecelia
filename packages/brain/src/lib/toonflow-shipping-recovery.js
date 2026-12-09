import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { verifyCodingMergeCandidate, verifyGitHubCandidate } from './managed-github-candidate.js';
import { readToonflowPreparation } from './toonflow-preparation.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const fields = 'base,head,next_base,next_head,pr,repo,run_id,task_id';
const blocked = code => ({ status: 'blocked', code });
const matches = (record, identity) => Object.entries(identity).every(([key, value]) => record?.[key] === value);

export function isToonflowRecoveryRequest(request) {
  return request && Object.keys(request).sort().join(',') === fields && request.repo === TOONFLOW.repo
    && typeof request.task_id === 'string' && UUID.test(request.task_id)
    && typeof request.run_id === 'string' && UUID.test(request.run_id)
    && Number.isSafeInteger(request.pr) && request.pr > 0
    && [request.base, request.head, request.next_base, request.next_head].every(value => typeof value === 'string' && SHA.test(value))
    && request.head !== request.base && request.base !== request.next_base && request.head !== request.next_base
    && request.head !== request.next_head && request.next_head !== request.next_base;
}

function originalCandidate(task, request) {
  if (task?.id !== request.task_id || task.status !== 'failed' || task.claimed_by !== null
    || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !matchesToonflowCodingPayload(task.payload) || task.payload.work_kind !== 'coding_mutation'
    || task.payload.base_sha !== request.base || task.payload.current_run_id !== request.run_id
    || task.result?.ship_terminal) return null;

  const { repo, pr, head } = request;
  const url = `https://github.com/${repo}/pull/${pr}`;
  const candidate = task.result?.ship_candidate;
  const preparation = readToonflowPreparation(task);
  if (candidate?.task_id !== task.id || typeof candidate.actor !== 'string' || !candidate.actor.trim()
    || preparation?.actor !== candidate.actor || preparation.run_id !== request.run_id) return null;
  // Checks the historical candidate's frozen evidence under the actor who issued it.
  // This temporary view is used only for proof validation and is never saved or dispatched.
  const registered = { ...task, status: 'in_progress', claimed_by: candidate.actor };
  const verification = verifyCodingMergeCandidate(registered, { repo, pr, head, url });
  if (!verification) return null;
  return { actor: candidate.actor, url, branch: task.payload.branch, pending: verification.pending_criteria ?? [] };
}

function originalWorker(oldRun, request, branch) {
  if (!matches(oldRun, { task_id: request.task_id, run_id: request.run_id })
    || !['failed', 'timeout'].includes(oldRun.status) || oldRun.ended_at == null
    || !Number.isFinite(new Date(oldRun.ended_at).getTime())
    || !matches(oldRun.context, { source: 'executor', executor: 'codex-bridge', task_type: 'codex_dev' })) return null;
  const identity = { task_id: request.task_id, run_id: request.run_id, machine_id: 'us-mac-m4',
    account_id: 'team6', repo: TOONFLOW.repo, branch };
  const launch = oldRun.context.coding_launch;
  const confirmed = (launch?.schema_version === 'fleet-coding-start/v1' && ['accepted', 'already_accepted'].includes(launch.status))
    || (launch?.schema_version === 'fleet-coding-inspect/v1' && ['submitted', 'running', 'exited'].includes(launch.status));
  return confirmed && matches(launch, identity) ? identity : null;
}

export async function readToonflowRecoveryGitHub(path) {
  const token = await resolveGitHubToken();
  const response = await fetch(new URL(path, 'https://api.github.com'), {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw Error('Toonflow GitHub evidence unavailable');
  return response.json();
}

function isDescendant(comparison, ancestor) {
  return comparison?.status === 'ahead' && Number.isSafeInteger(comparison.ahead_by) && comparison.ahead_by > 0
    && comparison.behind_by === 0 && comparison.base_commit?.sha === ancestor
    && comparison.merge_base_commit?.sha === ancestor;
}

/** Verify identity and ancestry using authoritative task/run rows. Before recording
 * recovery, a protected writer must verify the unchanged change scope and obtain the
 * original frozen acceptance for the new HEAD, then recheck under a task/run/receipt lock. */
export async function verifyToonflowShippingRecovery({ pool, task, oldRun, request, alreadyReserved }, {
  inspectRun = inspectManagedCodingRun, verifyPull = verifyGitHubCandidate, readGitHub = readToonflowRecoveryGitHub,
} = {}) {
  if (!isToonflowRecoveryRequest(request)) return blocked('TOONFLOW_RECOVERY_REQUEST_INVALID');
  if (alreadyReserved !== false) return blocked('TOONFLOW_RECOVERY_RESERVATION_UNAVAILABLE');
  const original = originalCandidate(task, request);
  if (!original) return blocked('TOONFLOW_RECOVERY_ORIGINAL_CANDIDATE_UNCONFIRMED');
  const worker = originalWorker(oldRun, request, original.branch);
  if (!worker) return blocked('TOONFLOW_RECOVERY_OLD_RUN_UNCONFIRMED');

  const next = { repo: request.repo, pr: request.pr, head: request.next_head, url: original.url };
  const base = request.next_base;
  const verifyCurrentPull = () => verifyPull(next, base, original.branch);
  const compare = (from, to) => readGitHub(`/repos/${TOONFLOW.repo}/compare/${from}...${to}`);
  try {
    const observed = await inspectRun({ pool, ...worker });
    if (!matches(observed, worker) || observed.schema_version !== 'fleet-coding-inspect/v1' || observed.status !== 'exited'
      || !Number.isSafeInteger(observed.exit_code) || observed.exit_code <= 0 || observed.signal !== null) {
      return blocked('TOONFLOW_RECOVERY_OLD_RUN_UNCONFIRMED');
    }
    if (!await verifyCurrentPull()) return blocked('TOONFLOW_RECOVERY_GITHUB_MISMATCH');
    const [advancedBase, rebasedHead] = await Promise.all([compare(request.base, base), compare(base, next.head)]);
    if (!isDescendant(advancedBase, request.base) || !isDescendant(rebasedHead, base) || !await verifyCurrentPull()) {
      return blocked('TOONFLOW_RECOVERY_GITHUB_MISMATCH');
    }
  } catch {
    return blocked('TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE');
  }

  return { status: 'identity_verified', task_id: task.id, run_id: request.run_id, old_head: request.head, old_base: request.base,
    actor: original.actor, branch: original.branch, base, ...next, frozen_pending_criteria: original.pending,
    required_before_recovery: ['same_change_scope', 'signed_frozen_acceptance_for_new_head', 'transactional_reservation'] };
}
