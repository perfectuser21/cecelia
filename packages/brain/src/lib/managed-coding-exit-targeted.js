import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';
import { blockExitedManagedCoding } from './managed-coding-exit-reconcile.js';

async function snapshot(db, taskId, request, lock = false) {
  const { rows } = await db.query(`SELECT t.id,t.task_type,t.status,t.executor_kind,t.claimed_by,
    t.claimed_at::text AS claimed_at,t.payload,t.result,t.pr_url,t.blocked_reason,
    r.context->'coding_launch' AS coding_launch,r.result->'managed_coding_exit' AS receipt,
    EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type='managed_coding_exit_reconciled'
      AND e.payload=r.result->'managed_coding_exit') AS audited
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz
      AND r.status='failed' AND r.ended_at BETWEEN r.started_at AND clock_timestamp()
      AND r.error_message='managed_coding_worker_exited'
      AND r.result->'exit_code'=r.result#>'{managed_coding_exit,exit_code}' ${lock ? 'FOR UPDATE OF t,r' : ''}`, [taskId, request.claimer, request.claim_epoch]);
  return rows.length === 1 ? rows[0] : null;
}

function validated(task, request) {
  if (!task || task.status !== 'in_progress' || task.pr_url || task.result?.ship_candidate
    || task.claimed_by !== request.claimer
    || task.payload?.current_run_id !== request.run_id || !task.audited) return null;
  const identity = binding(task), receipt = task.receipt;
  if (!identity || receipt?.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !identityFields.every(key => receipt[key] === identity[key])
    || receipt.claimed_by !== task.claimed_by || receipt.claimed_at !== task.claimed_at
    || receipt.retry_safe !== false || !Number.isInteger(receipt.exit_code) || receipt.exit_code === 0
    || !(receipt.signal === null || /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal ?? ''))
    || !Number.isFinite(Date.parse(receipt.observed_at)) || Date.parse(receipt.observed_at) > Date.now()) return null;
  return identity;
}

export async function recoverExitedManagedCoding({ pool, taskId, request }, { inspect, transaction } = {}) {
  const original = await snapshot(pool, taskId, request);
  if (original?.status === 'blocked' && original.blocked_reason === 'managed_coding_worker_exited'
    && original.claimed_by === request.claimer
    && original.payload?.current_run_id === request.run_id) {
    const { rows } = await pool.query(`SELECT 1 FROM task_events WHERE task_id=$1
      AND event_type='managed_coding_exit_task_blocked' AND payload->>'run_id'=$2
      AND payload->>'claimed_by'=$3 AND payload->>'claimed_at'=$4`,
    [taskId, request.run_id, request.claimer, original.claimed_at]);
    if (rows.length === 1) return { status: 'blocked', replay: true };
  }
  const identity = validated(original, request);
  if (!identity) return { status: 'unconfirmed' };
  const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  let live;
  try { live = await inspectRun({ pool, ...identity }); } catch { return { status: 'unconfirmed' }; }
  if (live?.schema_version !== 'fleet-coding-inspect/v1' || live.status !== 'exited'
    || !identityFields.every(key => live[key] === identity[key])
    || live.exit_code !== original.receipt.exit_code || (live.signal ?? null) !== original.receipt.signal) {
    return { status: 'unconfirmed' };
  }
  const transact = transaction ?? (await import('../execution-directory/store.js')).transaction;
  return transact(pool, async db => {
    const gate = await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0)) AS acquired WHERE current_setting('transaction_isolation')='read committed'", [taskId]);
    if (gate.rows[0]?.acquired !== true) return { status: 'conflict' };
    const current = await snapshot(db, taskId, request, true);
    if (!isDeepStrictEqual(current, original) || !validated(current, request)) return { status: 'changed' };
    await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [taskId]);
    const changed = await blockExitedManagedCoding(db, current, identity.run_id);
    if (changed.rowCount !== 1) return { status: 'conflict' };
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_task_blocked',$2)",
      [taskId, { ...identity, claimed_by: current.claimed_by, claimed_at: current.claimed_at }]);
    return { status: 'blocked' };
  });
}

export async function readExitedManagedCoding(pool, taskId) {
  const { rows } = await pool.query(`SELECT id AS task_id,status,claimed_by AS claimer,claimed_at::text AS claim_epoch,
    payload->>'current_run_id' AS run_id,blocked_reason FROM tasks
    WHERE id=$1 AND task_type='codex_dev' AND executor_kind='external-worker'`, [taskId]);
  return rows.length === 1 ? rows[0] : null;
}
