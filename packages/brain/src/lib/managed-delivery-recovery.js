import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';

export const MANAGED_DELIVERY_RETRY_LIMIT = 10;
export const ACTIVE_CLAIM_SQL = `l.task_id=t.id AND l.claimer=t.claimed_by AND l.claimed_at=t.claimed_at
  AND l.source='claim' AND l.released_at IS NULL AND l.lease_until>clock_timestamp()`;

function deny(reason) {
  const code = 'VERIFIED_MERGE_MANAGED_' + reason;
  throw Object.assign(new Error(code), { code, managedAudited: true });
}

export function recoveryIdentity(task) {
  return { claimer: task.claimed_by, claim_epoch: task.claimed_at,
    run_id: task.payload?.current_run_id, head_sha: task.result?.ship_candidate?.head_sha };
}

async function checkBudget(db, taskId, attempt) {
  const { rows: [row] } = await db.query(`
    SELECT count(*) FILTER (WHERE event_type='managed_delivery_deferred')::int AS deferred,
      bool_or(event_type='managed_delivery_rejected') AS rejected,
      bool_or(event_type='managed_delivery_deferred'
        AND payload->>'code' IS DISTINCT FROM 'VERIFIED_MERGE_MANAGED_EXIT_PENDING') AS tried,
      bool_or(event_type='managed_delivery_deferred' AND created_at>clock_timestamp()-interval '2 minutes'
        AND payload->>'code' IS DISTINCT FROM 'VERIFIED_MERGE_MANAGED_EXIT_PENDING') AS recent,
      jsonb_agg(payload) FILTER (WHERE event_type='managed_delivery_recovery_attempt') AS attempts
    FROM task_events WHERE task_id=$1 AND event_type IN
      ('managed_delivery_deferred','managed_delivery_rejected','managed_delivery_recovery_attempt')`, [taskId]);
  if (row.rejected) deny('REJECTED');
  if (row.deferred >= MANAGED_DELIVERY_RETRY_LIMIT) deny('RETRY_LIMIT');
  const active = (row.attempts ?? []).filter(item => item?.deferred_count === row.deferred);
  if (row.recent || !isDeepStrictEqual(active, attempt ? [attempt] : [])) deny('RETRY_PENDING');
  return row;
}

async function checkLease(db, taskId) {
  await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [taskId]);
  const lease = await db.query(`SELECT t.id FROM tasks t JOIN task_leases l ON ${ACTIVE_CLAIM_SQL}
    WHERE t.id=$1`, [taskId]);
  if (lease.rowCount !== 1) deny('LEASE_REQUIRED');
}

export async function reserveManagedDelivery(pool, task, launch, receipt, freshExit) {
  const { transaction } = await import('../execution-directory/store.js');
  return transaction(pool, async db => {
    const locked = await db.query(`
      SELECT t.id FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
      WHERE t.id=$1 AND t.status='in_progress' AND t.claimed_by=$2 AND t.claimed_at=$3
        AND t.payload=$4 AND t.result=$5 AND r.status='running' AND r.ended_at IS NULL
        AND (t.pr_url IS NULL OR t.pr_url=t.result#>>'{ship_candidate,pr_url}')
        AND r.context->'coding_launch'=$6 AND r.result->'managed_coding_exit'=$7 FOR UPDATE OF t,r`,
    [task.id, task.claimed_by, task.claimed_at, task.payload, task.result, launch, receipt]);
    if (locked.rowCount !== 1) deny('IDENTITY_MISMATCH');
    const { deferred, tried, attempts } = await checkBudget(db, task.id);
    const retry = !freshExit || Boolean(tried || attempts);
    const identity = binding({ ...task, coding_launch: launch }, { allowCandidate: true });
    const candidate = task.result.ship_candidate;
    if (freshExit && !isDeepStrictEqual(freshExit, { launch, receipt, candidate })) deny('IDENTITY_MISMATCH');
    if (retry) {
      if (!identity || candidate.repo !== identity.repo || (candidate.branch != null && candidate.branch !== identity.branch)
        || (task.pr_url && task.pr_url !== candidate.pr_url)
        || task.result.coding_pathway_selection?.actor !== task.claimed_by) deny('IDENTITY_MISMATCH');
      await checkLease(db, task.id);
    }
    const attempt = { ...recoveryIdentity(task), deferred_count: deferred, retry };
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

export async function checkManagedReservation(db, taskId, attempt) {
  if (attempt.retry) await checkLease(db, taskId);
  await checkBudget(db, taskId, attempt);
}
