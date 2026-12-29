import { isDeepStrictEqual } from 'node:util';
import { identityFields, launchIdentity } from './managed-coding-exit-identity.js';

// 仅投影核验后的退出字段，原始回执和运行身份留在 Brain。
export async function verifiedDirectorManagedExit(pool, task, projectId) {
  if (!projectId || task.project_id !== projectId || task.status !== 'blocked'
    || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || task.blocked_reason !== 'managed_coding_worker_exited') return null;
  const {rows} = await pool.query(`SELECT t.id,t.project_id,t.status,t.task_type,t.executor_kind,t.claimed_by,
    t.claimed_at::text AS claimed_at,t.payload,t.blocked_reason,t.result->'ship_candidate' AS candidate,
    r.run_id,r.status AS run_status,r.started_at,r.ended_at,r.error_message,
    r.context->'coding_launch' AS coding_launch,r.result->'managed_coding_exit' AS receipt,
    r.result->'exit_code' AS run_exit_code,
    EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type='managed_coding_exit_reconciled'
      AND e.payload=r.result->'managed_coding_exit') AS audited
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND t.project_id=$2 AND t.status='blocked' AND t.blocked_reason='managed_coding_worker_exited'`,
  [task.id,projectId]);
  if (rows.length !== 1) return null;
  const row=rows[0], receipt=row.receipt, identity=launchIdentity(row,row.payload?.current_run_id,row.coding_launch);
  if (row.id !== task.id || row.project_id !== task.project_id || row.task_type !== 'codex_dev'
    || row.executor_kind !== 'external-worker' || !row.claimed_by || !row.claimed_at
    || row.claimed_by !== task.claimed_by || Date.parse(row.claimed_at) !== new Date(task.claimed_at).getTime()
    || row.payload?.current_run_id !== task.payload?.current_run_id || row.payload?.branch !== task.payload?.branch
    || row.payload?.base_repo !== task.payload?.base_repo || !identity || !row.audited
    || row.run_status !== 'failed' || row.error_message !== 'managed_coding_worker_exited'
    || !Number.isFinite(Date.parse(row.started_at)) || !Number.isFinite(Date.parse(row.ended_at))
    || Date.parse(row.ended_at) < Date.parse(row.started_at) || Date.parse(row.ended_at) > Date.now()
    || !receipt || receipt.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !identityFields.every(key => receipt[key] === identity[key])
    || receipt.claimed_by !== row.claimed_by || receipt.claimed_at !== row.claimed_at
    || receipt.retry_safe !== false || !Number.isInteger(receipt.exit_code) || receipt.exit_code === 0
    || !isDeepStrictEqual(receipt.exit_code,row.run_exit_code)
    || !(receipt.signal === null || /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal ?? ''))
    || !Number.isFinite(Date.parse(receipt.observed_at)) || Date.parse(receipt.observed_at) > Date.now()) return null;
  if (!isDeepStrictEqual(row.candidate ?? null, task.result?.ship_candidate ?? null)) return null;
  return {
    state: 'verified_exited',
    exit_code: receipt.exit_code,
    signal: receipt.signal,
    candidate_registered: row.candidate != null,
  };
}
