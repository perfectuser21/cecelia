import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';
import { relevantRejectionSql, currentRunDeferredSql, hasAuthorizedRunBudget } from './managed-delivery-run-budget.js';

export const MANAGED_DELIVERY_RETRY_LIMIT = 10;
export const ACTIVE_CLAIM_SQL = `l.task_id=t.id AND l.claimer=t.claimed_by AND l.claimed_at=t.claimed_at
  AND l.source='claim' AND l.released_at IS NULL AND l.lease_until>clock_timestamp()`;

export const MANAGED_CONFLICT_SQL = `EXISTS(SELECT 1 FROM task_runs other WHERE other.task_id=t.id AND other.run_id IS DISTINCT FROM r.run_id
        AND (other.ended_at IS NULL OR other.status NOT IN ('success','failed','timeout','cancelled'))) AS other_run,
      EXISTS(SELECT 1 FROM callback_queue WHERE task_id=t.id AND processed_at IS NULL) AS callback_pending,
      (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold']) OR EXISTS(SELECT 1 FROM projection_commands WHERE entity_id=t.id AND entity_type='tasks'
        AND command_type='cancel_requested')
      OR EXISTS(SELECT 1 FROM task_events WHERE task_id=t.id AND event_type IN
        ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped')) AS stopped,
      EXISTS(SELECT 1 FROM task_leases l WHERE l.task_id=t.id AND l.released_at IS NULL
        AND (l.claimer IS DISTINCT FROM t.claimed_by OR l.claimed_at IS DISTINCT FROM t.claimed_at)) AS lease_conflict`;

export const OPEN_RECOVERY_SQL = `e.event_type='managed_delivery_recovery_attempt'
  AND NOT EXISTS (SELECT 1 FROM task_events outcome
    WHERE outcome.task_id=e.task_id AND outcome.created_at>=e.created_at
      AND outcome.event_type IN ('managed_delivery_deferred','managed_delivery_rejected','verified_merge_reconciled')
      AND outcome.payload->>'attempt_id'=e.payload->>'attempt_id')`;

function deny(reason) {
  const code = 'VERIFIED_MERGE_MANAGED_' + reason;
  throw Object.assign(new Error(code), { code, managedAudited: true });
}

export function recoveryIdentity(task) {
  return { claimer: task.claimed_by, claim_epoch: task.claimed_at,
    run_id: task.payload?.current_run_id, head_sha: task.result?.ship_candidate?.head_sha };
}

async function checkBudget(db, taskId, runId, attempt, review) {
  const authorized=await hasAuthorizedRunBudget(db,taskId,runId);
  const scope=authorized?currentRunDeferredSql('e','t',"t.payload->>'current_run_id'"):'TRUE';
  const { rows: [row] } = await db.query(`
    SELECT count(*) FILTER (WHERE e.event_type='managed_delivery_deferred' AND (${scope}))::int AS deferred,
      bool_or(${authorized?relevantRejectionSql('e','t'):"e.event_type='managed_delivery_rejected'"}) AS rejected,
      bool_or(e.event_type='managed_delivery_deferred' AND (${scope})
        AND e.payload->>'code' IS DISTINCT FROM 'VERIFIED_MERGE_MANAGED_EXIT_PENDING') AS tried,
      bool_or(e.event_type='managed_delivery_deferred' AND (${scope}) AND e.created_at>clock_timestamp()-interval '2 minutes'
        AND e.payload->>'code' IS DISTINCT FROM 'VERIFIED_MERGE_MANAGED_EXIT_PENDING') AS recent,
      jsonb_agg(e.payload) FILTER (WHERE ${OPEN_RECOVERY_SQL}) AS attempts
    FROM task_events e JOIN tasks t ON t.id=e.task_id WHERE e.task_id=$1 AND e.event_type IN
      ('managed_delivery_deferred','managed_delivery_rejected','managed_delivery_recovery_attempt')`, [taskId]);
  if (row.rejected) deny('REJECTED');
  if (review) {
    if (!authorized || row.deferred !== MANAGED_DELIVERY_RETRY_LIMIT) deny('REVIEW_INELIGIBLE');
  } else if (row.deferred >= MANAGED_DELIVERY_RETRY_LIMIT) deny('RETRY_LIMIT');
  if (row.recent || !isDeepStrictEqual(row.attempts ?? [], attempt ? [attempt] : [])) deny('RETRY_PENDING');
  return row;
}

async function checkLease(db, taskId, expected) {
  await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [taskId]);
  const lease = await db.query(`SELECT t.id FROM tasks t JOIN task_leases l ON ${ACTIVE_CLAIM_SQL}
    WHERE t.id=$1`, [taskId]);
  if (lease.rowCount === 1) return;
  const none=await db.query('SELECT 1 FROM task_leases WHERE task_id=$1 LIMIT 1',[taskId]);
  if(none.rowCount || !expected?.run_id || !expected?.claimer || !expected?.claim_epoch) deny('LEASE_REQUIRED');
  const {readManagedWorkspaceResumeReservation}=await import('./managed-workspace-resume-read.js');
  let manifest;try{manifest=await readManagedWorkspaceResumeReservation(db,taskId,expected.run_id);}catch{deny('LEASE_REQUIRED');}
  if(!manifest||!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(manifest.schema_version)
    ||manifest.claimed_by!==expected.claimer)deny('LEASE_REQUIRED');
  const same=await db.query('SELECT $1::timestamptz=$2::timestamptz AS same',[manifest.claim_epoch,expected.claim_epoch]);
  if(same.rows[0]?.same!==true)deny('LEASE_REQUIRED');
}

export async function reserveManagedDelivery(pool, task, launch, receipt, freshExit, review) {
  const { transaction } = await import('../execution-directory/store.js');
  return transaction(pool, async db => {
    const locked = await db.query(`
      SELECT t.id, ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')")} AS workspace_resume_inspect FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
      WHERE t.id=$1 AND t.status='in_progress' AND t.claimed_by=$2 AND t.claimed_at=$3
        AND t.payload=$4 AND t.result=$5 AND r.status='running' AND r.ended_at IS NULL
        AND (t.pr_url IS NULL OR t.pr_url=t.result#>>'{ship_candidate,pr_url}')
        AND r.context->'coding_launch'=$6 AND r.result->'managed_coding_exit'=$7 FOR UPDATE OF t,r`,
    [task.id, task.claimed_by, task.claimed_at, task.payload, task.result, launch, receipt]);
    if (locked.rowCount !== 1) deny('IDENTITY_MISMATCH');
    const { deferred, tried } = await checkBudget(db, task.id, task.payload?.current_run_id, null, review);
    const retry = !freshExit || Boolean(tried);
    const identity = binding({ ...task, coding_launch: launch, workspace_resume_inspect:locked.rows[0].workspace_resume_inspect }, { allowCandidate: true });
    const candidate = task.result.ship_candidate;
    if (freshExit && !isDeepStrictEqual(freshExit, { launch, receipt, candidate })) deny('IDENTITY_MISMATCH');
    if (retry) {
      if (!identity || candidate.repo !== identity.repo || (candidate.branch != null && candidate.branch !== identity.branch)
        || (task.pr_url && task.pr_url !== candidate.pr_url)
        || task.result.coding_pathway_selection?.actor !== task.claimed_by) deny('IDENTITY_MISMATCH');
      await checkLease(db, task.id, recoveryIdentity(task));
    }
    const attempt = { attempt_id: randomUUID(), ...recoveryIdentity(task), deferred_count: deferred, retry };
    if (review) {
      const {checkMachineReview}=await import('./managed-machine-review.js');
      const reservation=await checkMachineReview(db,task,receipt,review,MANAGED_DELIVERY_RETRY_LIMIT,attempt);
      await db.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_machine_read_reserved',$2,clock_timestamp())",[task.id,reservation]);
      return {launch,receipt,attempt,identity,reservation};
    }
    await db.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
      VALUES($1,'managed_delivery_recovery_attempt',$2,clock_timestamp())`, [task.id, attempt]);
    return { launch, receipt, attempt, identity };
  });
}

export async function confirmManagedExit(pool, snapshot, inspect) {
  const { identity, receipt } = snapshot;
  const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  let signed;
  try { signed = await inspectRun({ pool, ...identity }); } catch { signed = null; }
  if (signed?.schema_version !== 'fleet-coding-inspect/v1' || signed.status !== 'exited'
    || !identityFields.every(key => signed[key] === identity[key])
    || signed.exit_code !== receipt.exit_code || signed.signal !== receipt.signal) {
    const code = 'VERIFIED_MERGE_MANAGED_EXIT_UNCONFIRMED';
    throw Object.assign(new Error(code), { code });
  }
}

export async function checkManagedReservation(db, taskId, attempt, task, snapshot) {
  if (snapshot?.reservation) {
    const {reservation,receipt}=snapshot;
    await checkLease(db,taskId,attempt);
    await checkBudget(db,taskId,attempt.run_id,null,reservation.review);
    const {checkMachineReview}=await import('./managed-machine-review.js');
    await checkMachineReview(db,task,receipt,reservation.review,MANAGED_DELIVERY_RETRY_LIMIT,attempt,reservation);
    return;
  }
  if (attempt.retry) await checkLease(db, taskId, attempt);
  await checkBudget(db, taskId, attempt.run_id, attempt);
}
