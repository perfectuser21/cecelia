import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { codingPathwayCandidateVerification, MANAGED_CI_RECOVERY_RESULT_KEY as markerKey } from './coding-pathway-completion.js';
import { recordManagedRecoveryCodingLaunch, startRun } from './task-run.js';
import { transaction } from '../execution-directory/store.js';
import { dispatchCodingLaunch, inspectManagedCodingRun } from '../execution-directory/coding-worker.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const source = 'managed-ci-recovery';

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

function matchesCandidate(task, observed) {
  const candidate = task.result?.ship_candidate;
  const repository = task.payload?.base_repo ?? task.payload?.repo;
  return task.task_type === 'codex_dev' && task.executor_kind === 'external-worker' && task.status === 'in_progress'
    && [observed.repo, `https://github.com/${observed.repo}`, observed.repo.split('/')[1]].includes(repository)
    && Boolean(task.claimed_at) && typeof task.claimed_by === 'string' && task.claimed_by.length > 0
    && candidate?.task_id === task.id && candidate.actor === task.claimed_by
    && candidate.repo === observed.repo && candidate.pr_number === observed.pr && candidate.head_sha === observed.head
    && candidate.pr_state === 'OPEN' && candidate.merged === false
    && candidate.pr_url === `https://github.com/${observed.repo}/pull/${observed.pr}`
    && task.payload?.branch === observed.branch && uuid.test(task.payload?.current_run_id ?? '');
}

function matchesWorkerReceipt(worker, { taskId, runId, repo, branch, accountId }) {
  const acceptedStart = worker?.schema_version === 'fleet-coding-start/v1'
    && ['accepted', 'already_accepted'].includes(worker.status);
  const inspectedStart = worker?.schema_version === 'fleet-coding-inspect/v1'
    && ['submitted', 'running', 'exited'].includes(worker.status);
  return (acceptedStart || inspectedStart) && worker.task_id === taskId && worker.run_id === runId
    && worker.repo === repo && worker.branch === branch && worker.machine_id === 'us-mac-m4'
    && /^team[1-6]$/.test(worker.account_id ?? '') && (accountId === undefined || worker.account_id === accountId);
}

function workerIdentity(task, observed) {
  const worker = task.coding_launch;
  if (!matchesWorkerReceipt(worker, { taskId: task.id, runId: task.payload.current_run_id,
    repo: observed.repo, branch: observed.branch })) reject('MANAGED_CI_RECOVERY_INELIGIBLE');
  return worker;
}

function replacementIdentity(task, marker) {
  return { taskId: task.id, runId: marker.run_id, repo: marker.repo, branch: marker.branch, accountId: marker.worker.account_id };
}

async function loadCandidate(pool, observed) {
  const url = `https://github.com/${observed.repo}/pull/${observed.pr}`;
  const { rows } = await pool.query(`
    SELECT t.id,t.task_type,t.status,t.executor_kind,t.claimed_by,t.claimed_at::text AS claimed_at,t.payload,t.result,
           r.context->'coding_launch' AS coding_launch,
           r.context->'managed_ci_recovery' AS recovery_reservation
      FROM tasks t LEFT JOIN task_runs r
        ON r.task_id = t.id AND r.run_id = t.payload->>'current_run_id'
     WHERE t.status = 'in_progress' AND t.result #>> '{ship_candidate,pr_url}' = $1
     LIMIT 2`, [url]);
  if (rows.length !== 1) reject('MANAGED_CI_RECOVERY_INELIGIBLE');
  return rows[0];
}

function sameEvent(marker, observed) {
  return marker?.repo === observed.repo && marker.pr === observed.pr && marker.head === observed.head
    && marker.run === observed.run && marker.attempt === observed.attempt && marker.branch === observed.branch;
}

function ownsReservation(task, marker) {
  return marker.run_id === task.payload.current_run_id
    && isDeepStrictEqual(task.recovery_reservation, { ...marker, status: 'reserved' });
}

async function claimRecovery(pool, task, marker, beginRun) {
  return transaction(pool, async db => {
    const result = await db.query(`
      UPDATE tasks
         SET payload = payload || jsonb_build_object('current_run_id',$2::text,'run_status','triggered','run_triggered_at',NOW()),
             result = jsonb_set(result, '{managed_ci_recovery}', $3::jsonb),
             updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress' AND executor_kind = 'external-worker'
         AND payload->>'current_run_id' = $4 AND claimed_by = $5 AND claimed_at = $6::timestamptz
         AND result->'coding_pathway_selection' = $7::jsonb AND result->'ship_candidate' = $8::jsonb
         AND payload = $9::jsonb
         AND NOT (result ? 'managed_ci_recovery')`, [
      task.id, marker.run_id, JSON.stringify(marker), marker.old_run_id, task.claimed_by, task.claimed_at,
      JSON.stringify(task.result.coding_pathway_selection), JSON.stringify(task.result.ship_candidate), JSON.stringify(task.payload),
    ]);
    if (result.rowCount !== 1) return false;
    const run = await beginRun({ taskId: task.id, runId: marker.run_id, source, context: { [markerKey]: marker } }, { pool: db });
    if (!run?.created) reject('MANAGED_CI_RECOVERY_RESERVATION_FAILED');
    return true;
  });
}

async function markLaunched(pool, task, marker, receipt) {
  const identity = replacementIdentity(task, marker);
  if (!matchesWorkerReceipt(receipt, identity)) reject('MANAGED_CI_RECOVERY_NEW_RUN_UNCONFIRMED');
  if (marker.status === 'launched' && matchesWorkerReceipt(task.coding_launch, identity)) return marker;

  return transaction(pool, async db => {
    const next = { ...marker, status: 'launched' };
    const result = await db.query(`
      UPDATE tasks
         SET result = jsonb_set(result, '{managed_ci_recovery}', $3::jsonb), updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress' AND executor_kind = 'external-worker'
         AND payload->>'current_run_id' = $2 AND result->'managed_ci_recovery' = $4::jsonb
         AND claimed_by = $5 AND claimed_at = $6::timestamptz
         AND result->'coding_pathway_selection' = $7::jsonb AND result->'ship_candidate' = $8::jsonb`,
    [task.id, marker.run_id, JSON.stringify(next), JSON.stringify(marker), task.claimed_by, task.claimed_at,
      JSON.stringify(task.result.coding_pathway_selection), JSON.stringify(task.result.ship_candidate)]);
    if (result.rowCount !== 1) return marker;
    const saved = await recordManagedRecoveryCodingLaunch({ taskId: task.id, runId: marker.run_id, receipt,
      reservation: { ...marker, status: 'reserved' } }, { transactionClient: db });
    if (!matchesWorkerReceipt(saved, identity)) reject('MANAGED_CI_RECOVERY_NEW_RUN_UNCONFIRMED');
    return next;
  });
}

export async function recoverManagedCiRun({ pool, observed }, {
  inspect = inspectManagedCodingRun,
  verify = codingPathwayCandidateVerification,
  startRun: beginRun = startRun,
  launch = identity => dispatchCodingLaunch({
    pool, task: identity.task, runId: identity.runId, branch: identity.branch, accountId: identity.accountId,
    beforeStart: identity.confirmReservation,
  }),
} = {}) {
  const task = await loadCandidate(pool, observed);
  if (!matchesCandidate(task, observed) || !verify(task)) reject('MANAGED_CI_RECOVERY_INELIGIBLE');
  let marker = task.result[markerKey];
  if (marker) {
    if (!sameEvent(marker, observed) || !ownsReservation(task, marker)
      || !['reserved', 'launched'].includes(marker.status)) reject('MANAGED_CI_RECOVERY_ALREADY_RESERVED');
    const existing = await inspect({ pool, ...marker.worker, run_id: marker.run_id });
    if (['submitted', 'running', 'exited'].includes(existing?.status)) {
      return markLaunched(pool, task, marker, existing);
    }
    if (marker.status !== 'reserved' || existing?.status !== 'not_found') reject('MANAGED_CI_RECOVERY_NEW_RUN_UNCONFIRMED');
  } else {
    const worker = workerIdentity(task, observed);
    const stopped = await inspect({ pool, ...worker });
    if (stopped?.status !== 'exited') reject('MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED');
    marker = { ...observed, status: 'reserved', run_id: randomUUID(), old_run_id: worker.run_id, worker };
    if (!await claimRecovery(pool, task, marker, beginRun)) {
      const current = await loadCandidate(pool, observed);
      const raced = current.result?.[markerKey];
      if (sameEvent(raced, observed) && ownsReservation(current, raced)) return { ...raced, status: 'reserved' };
      reject('MANAGED_CI_RECOVERY_RESERVATION_FAILED');
    }
  }
  const confirmReservation = async () => {
    const current = await loadCandidate(pool, observed);
    if (current.id !== task.id || current.claimed_by !== task.claimed_by ||
      !isDeepStrictEqual(current.claimed_at, task.claimed_at) || !matchesCandidate(current, observed) ||
      !verify(current) || !ownsReservation(current, marker)) reject('MANAGED_CI_RECOVERY_RESERVATION_FAILED');
  };
  const receipt = await launch({ task, taskId: task.id, runId: marker.run_id,
    branch: observed.branch, accountId: marker.worker.account_id, confirmReservation });
  return markLaunched(pool, task, marker, receipt);
}
