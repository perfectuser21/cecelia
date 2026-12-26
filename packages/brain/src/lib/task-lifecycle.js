import { getTaskType, isExternalWorkerTask } from './task-type-registry.js';
import { finalizeTask, isTerminalStatus } from './task-terminal.js';
import { leaseResultDigest } from './task-lease-finish.js';

const snapshot = `
 SELECT t.id, t.task_type, t.status, t.row_version, t.executor_kind, t.claimed_by,
        t.updated_at, t.started_at, t.claimed_at, t.driver_heartbeat_at, t.completed_at, t.review_status, t.quality_gate,
        t.pr_status, t.pr_merged_at, t.pr_url IS NOT NULL AS has_pr,
        t.blocked_reason, t.blocked_at, t.blocked_until,
        t.error_message IS NOT NULL OR t.blocked_detail IS NOT NULL AS has_conflict,
        t.result->'handoff'->>'verdict' AS handoff_verdict,
        t.result->'independent_e2e'->>'verdict' AS acceptance,
        CASE WHEN jsonb_typeof(t.result->'ship_terminal'->'pending_criteria')='array'
          THEN jsonb_array_length(t.result->'ship_terminal'->'pending_criteria') END AS pending_criteria,
        t.status_history->-1->>'to' AS last_transition, t.parent_task_id, p.status AS parent_status,
        t.result->'ship_candidate' IS NOT NULL AS has_candidate,
        t.result->'ship_terminal' IS NOT NULL AS has_delivery,
        t.result->'lease_receipt' AS receipt, t.result->'external_execution' AS execution,
        t.result ?| ARRAY['workflow_control','workflow_common_runner','ship_candidate','ship_terminal',
                           'native_agent','handoff','independent_e2e','coding_pathway_selection']
          OR t.payload ? 'commander_protocol'
          OR t.payload->>'work_kind'='coding_mutation' AS controlled,
        l.claimer, l.lease_until, l.source AS lease_source,
        CASE l.source WHEN 'brain' THEN l.claimer IS NULL
          WHEN 'claim' THEN l.claimed_at=t.claimed_at AND l.claimer=t.claimed_by
          ELSE false END AS owner_matches,
        l.claimed_at::text AS claim_epoch, l.release_reason, l.released_at,
        l.source='claim' AND l.released_at >= l.claimed_at AND l.released_at <= now()
          AND l.released_at <= l.lease_until AND t.completed_at BETWEEN l.claimed_at AND l.released_at
          AND (t.started_at IS NULL OR t.started_at <= t.completed_at) AS finished,
        CASE WHEN l.task_id IS NULL THEN 'none' WHEN l.released_at IS NOT NULL THEN 'released'
          WHEN l.lease_until > now() THEN 'active' ELSE 'expired' END AS lease,
        runs.*, children.*
 FROM tasks t
 LEFT JOIN task_leases l ON l.task_id=t.id
 LEFT JOIN tasks p ON p.id=t.parent_task_id
 CROSS JOIN LATERAL (
   SELECT count(*)::int AS run_count, bool_or(status='running' AND ended_at IS NULL) AS open_run,
          bool_or((status='running') <> (ended_at IS NULL)) AS inconsistent_run,
          max(updated_at) AS last_run_update,
          (array_agg(status ORDER BY started_at DESC, id))[1] AS latest_run
   FROM task_runs WHERE task_id=t.id
 ) runs
 CROSS JOIN LATERAL (
   SELECT count(*)::int AS child_count, count(*) FILTER (WHERE status='in_progress')::int AS running_children
   FROM tasks WHERE parent_task_id=t.id
 ) children
 WHERE t.task_type IS DISTINCT FROM 'codex_dev'
   AND (CASE WHEN $1::uuid IS NULL THEN t.status IN ('in_progress','blocked') ELSE t.id=$1 END)
   AND ($2::text IS NULL OR t.task_type=$2)
 ORDER BY t.task_type, t.id`;

function verifiedReceipt(row) {
  const { receipt, execution } = row;
  if (!isExternalWorkerTask(row) || row.executor_kind !== 'external-worker' || row.controlled
      || row.claimed_by !== null || row.claimed_at !== null || row.driver_heartbeat_at !== null
      || row.has_pr || row.has_conflict || row.last_transition !== 'in_progress'
      || row.parent_task_id || row.child_count || row.run_count || row.pr_status || row.pr_merged_at
      || ![null, 'pending', 'pass'].includes(row.quality_gate)
      || ![null, 'pending', 'approved'].includes(row.review_status)
      || !row.finished || row.release_reason !== 'external_worker_finished'
      || !row.claimer?.trim() || receipt?.status !== 'completed' || receipt.claimer !== row.claimer
      || receipt.claim_epoch !== row.claim_epoch || !execution || typeof execution !== 'object'
      || Array.isArray(execution)) return false;
  try {
    return receipt.result_sha256 === leaseResultDigest(execution);
  } catch {
    return false;
  }
}

function classify(row) {
  const { id, task_type, status, row_version, controlled, receipt, ...facts } = row;
  delete facts.execution;
  const contract = getTaskType(task_type);
  const evidence = { ...facts, surface: contract?.surface ?? null, receipt_status: receipt?.status ?? null };
  const result = (group, reason) => ({ id, task_type, status, row_version, group, reason, evidence });
  if (isTerminalStatus(status)) return result('terminal', 'terminal_status');
  if (row.inconsistent_run || (row.lease === 'active' && !row.owner_matches)) {
    return result('pending_verification', 'conflicting_execution');
  }
  if (row.lease === 'active') return result('executing', 'active_lease');
  if (row.open_run) {
    if (status !== 'in_progress' || row.lease !== 'none' || receipt || row.completed_at) {
      return result('pending_verification', 'conflicting_execution');
    }
    return result('executing', 'open_run');
  }
  if (row.blocked_reason !== null || row.blocked_at !== null || row.blocked_until !== null) {
    return result('pending_verification', 'blocked_context');
  }
  if (status === 'in_progress' && verifiedReceipt(row)) {
    evidence.result_sha256 = receipt.result_sha256;
    return result('ready_to_close', 'released_worker_receipt');
  }
  if (row.running_children) return result('pending_verification', 'running_children');
  if (contract?.coding && (row.has_delivery || row.has_candidate)) {
    return result('pending_verification', 'coding_delivery_review');
  }
  if (row.claimed_by || row.driver_heartbeat_at) return result('pending_verification', 'owner_unconfirmed');
  if (controlled || receipt || row.pr_merged_at || row.completed_at || row.latest_run === 'success') {
    return result('pending_verification', 'unverified_delivery');
  }
  return result('pending_verification', contract?.db ? 'insufficient_evidence' : 'unknown_type');
}

export async function inspectLifecycle(db, { id, type } = {}) {
  return (await db.query(snapshot, [id, type])).rows.map(classify);
}

const conflict = () => Object.assign(new Error('lifecycle_conflict'), { statusCode: 409 });

export async function reconcileLifecycle(pool, { id, rowVersion, actor, reason }) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
      || !Number.isSafeInteger(rowVersion) || rowVersion < 0
      || typeof actor !== 'string' || !actor.trim() || actor.length > 200
      || typeof reason !== 'string' || !reason.trim() || reason.length > 1000) {
    throw Object.assign(new Error('invalid_lifecycle_request'), { statusCode: 400 });
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [id]);
    await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [id]);
    const [item] = await inspectLifecycle(db, { id });
    const request = { actor, reason, row_version: rowVersion };
    if (item?.status === 'completed') {
      const replay = await db.query(`SELECT 1 FROM task_events
        WHERE task_id=$1 AND event_type='lifecycle_reconciled' AND payload @> $2::jsonb`, [id, request]);
      if (!replay.rowCount) throw conflict();
      await db.query('COMMIT');
      return { id, status: 'completed', replayed: true };
    }
    if (item?.group !== 'ready_to_close' || item.row_version !== rowVersion) throw conflict();
    const outcome = await finalizeTask(db, id, 'completed', {
      onlyIfStatus: item.status, relay: false,
      where: { sql: 'row_version=$1 AND claimed_by IS NULL AND claimed_at IS NULL', params: [rowVersion] },
    });
    if (outcome.rowCount !== 1) throw conflict();
    await db.query(`UPDATE tasks SET row_version=row_version+1,
      status_history=COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'from',$2::text,'to','completed','source','lifecycle_reconciled','changed_at',now()))
      WHERE id=$1`, [id, item.status]);
    await db.query(`INSERT INTO task_events(task_id,event_type,payload)
      VALUES ($1,'lifecycle_reconciled',$2)`, [id, { ...request, from: item.status, to: 'completed', evidence: item.evidence }]);
    await db.query('COMMIT');
    return { id, status: 'completed', replayed: false };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
