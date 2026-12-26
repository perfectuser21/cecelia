import { tickTaskOwnershipSql } from './tick-task-ownership.js';
import { getTaskType, isExternalWorkerTask, TICK_DISPATCH_EXCLUDED } from './task-type-registry.js';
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
        runs.*, COALESCE(children.child_count, 0) AS child_count,
        COALESCE(children.running_children, 0) AS running_children,
        jsonb_build_object(
          'heartbeat_count', l.heartbeat_count, 'extend_count', l.extend_count,
          'queued_children', COALESCE(children.queued_children, 0),
          'tick_ownership', (${tickTaskOwnershipSql('t', 4)}),
          'headed', t.executor_kind='headed-session' OR t.payload->>'headed_manual'='true'
             OR t.payload ? 'headed_takeover',
          'assigned_to', t.assigned_to,
          'node_sample', t.task_type='script_run' AND t.payload #>> '{node_onboarding,mode}'='sample',
          'registered_qa_author', t.payload ? 'registered_qa_author',
          'qa_pr', t.payload #>> '{registered_qa_author,pr}',
          'qa_parent_id', t.payload #>> '{registered_qa_author,task_id}',
          'parent_claimed_by', p.claimed_by,
          'parent_executor_kind', p.executor_kind,
          'parent_pr_status', p.pr_status,
          'parent_pr_merged_at', p.pr_merged_at,
          'parent_handoff', p.result->'handoff'->>'verdict',
          'parent_has_delivery', p.result->'ship_terminal' IS NOT NULL
        ) || CASE WHEN $3::boolean AND t.task_type='script_run' THEN
          jsonb_build_object('last_script_host_resource_wait', (
            SELECT jsonb_build_object(
              'event_at', e.created_at, 'host', e.payload->'host', 'reason', e.payload->'reason',
              'observed_at', e.payload->'observed_at', 'checked_at', e.payload->'checked_at',
              'pressure', e.payload->'pressure', 'pressure_sources', e.payload->'pressure_sources',
              'cpu_pressure_percent', e.payload->'cpu_pressure_percent',
              'memory_pressure_percent', e.payload->'memory_pressure_percent'
            )
            FROM task_events e
            WHERE e.task_id=t.id AND e.event_type='script_host_resource_wait'
            ORDER BY e.created_at DESC, e.id DESC LIMIT 1
          ))
        WHEN t.status='blocked' AND t.blocked_reason='owner_decision'
          AND l.source='brain' AND l.released_at IS NULL AND t.result ? 'native_agent' THEN
          jsonb_build_object(
            'native_needs_review', t.result #> '{native_agent,needs_review}',
            'native_execution_stopped', t.result #> '{native_agent,receipt,execution_stopped}',
            'native_external_effects', t.result #> '{native_agent,receipt,evidence,external_effects}',
            'native_lease_retained', EXISTS (
              SELECT 1 FROM task_events e WHERE e.task_id=t.id
                AND e.event_type='native_agent_lease_retained_unsettled'
                AND e.created_at>=l.claimed_at AND e.payload->>'source'=l.source
            )
          )
        WHEN t.status='in_progress' AND t.task_type='workflow_dispatch'
          AND t.payload->>'commander_protocol'='commander-v2'
          AND t.result #>> '{workflow_control,phase}'='blocked' THEN
          jsonb_build_object(
            'commander_failure_reason', t.result #> '{workflow_control,failure,reason}',
            'commander_execution_stopped', t.result #> '{workflow_control,execution_stopped}',
            'commander_cleanup_completed', t.result #> '{workflow_control,delivery,cleanup,completed}',
            'commander_verdict', t.result #> '{workflow_control,verification,verdict}'
          )
        ELSE '{}'::jsonb END AS diagnostics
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
 LEFT JOIN (
   SELECT parent_task_id, count(*)::int AS child_count,
          count(*) FILTER (WHERE status='in_progress')::int AS running_children,
          count(*) FILTER (WHERE status='queued')::int AS queued_children
   FROM tasks WHERE parent_task_id IS NOT NULL AND ($1::uuid IS NULL OR parent_task_id=$1)
   GROUP BY parent_task_id
 ) children ON children.parent_task_id=t.id
 WHERE t.task_type IS DISTINCT FROM 'codex_dev'
   AND (CASE WHEN $3::boolean THEN t.status='queued' AND ($1::uuid IS NULL OR t.id=$1)
             WHEN $1::uuid IS NULL THEN t.status IN ('in_progress','blocked') ELSE t.id=$1 END)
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
  delete facts.diagnostics;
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

function diagnose({ diagnostics, ...row }) {
  const item = classify(row);
  const contract = getTaskType(row.task_type);
  Object.assign(item.evidence, diagnostics);
  const queued = row.status === 'queued';
  const report = (wait_reason, disposition = 'hold', dispatch = queued ? 'excluded' : 'not_queued') =>
    ({ ...item, wait_reason, disposition, dispatch });
  if (item.group === 'terminal') return report(item.reason, 'none');
  if (diagnostics.native_lease_retained && diagnostics.native_needs_review === true
      && diagnostics.native_execution_stopped === true && row.owner_matches && !row.inconsistent_run
      && diagnostics.heartbeat_count === 0 && diagnostics.extend_count > 0 && !row.driver_heartbeat_at) {
    return { ...report('native_lease_retained'), group: 'pending_verification', reason: 'native_lease_retained' };
  }
  if (row.lease === 'expired' && !row.inconsistent_run && diagnostics.commander_execution_stopped === false
      && diagnostics.commander_failure_reason === 'liveness_unknown') {
    return report('commander_stop_unknown');
  }
  if (item.group === 'executing' || item.reason === 'conflicting_execution') return report(item.reason);
  if (diagnostics.commander_execution_stopped === true && diagnostics.commander_cleanup_completed === false) {
    return report('commander_cleanup_pending');
  }
  if (diagnostics.registered_qa_author) {
    if (!row.parent_status || diagnostics.qa_parent_id !== row.parent_task_id) return report('qa_parent_unverified');
    return ['completed', 'failed'].includes(row.parent_status)
      ? report('qa_requires_review', 'verify') : report('qa_parent_open');
  }
  if (item.group === 'ready_to_close') return report(item.reason, 'ready_to_close');
  if (item.reason === 'blocked_context') return report(item.reason);
  const unclaimed = queued && row.claimed_by == null && !row.claimed_at && !row.driver_heartbeat_at
    && row.lease === 'none' && !row.run_count && !row.completed_at && !diagnostics.assigned_to
    && !row.has_conflict && !row.receipt && !row.has_pr && !row.pr_status && !row.pr_merged_at
    && !row.has_candidate && !row.has_delivery && !row.child_count;
  if (diagnostics.headed) {
    return report('headed_session', unclaimed ? 'await_claim' : 'owner_review');
  }
  if (row.claimed_by || row.claimed_at || row.driver_heartbeat_at) {
    return report(queued ? 'owner_unconfirmed' : item.reason, 'owner_review');
  }
  if (diagnostics.node_sample) {
    return report('node_sample', 'verify', queued && diagnostics.tick_ownership ? 'unknown' : undefined);
  }
  if (!queued) return report(item.reason, 'verify');
  if (diagnostics.tick_ownership === false) {
    if (unclaimed && !row.controlled && !row.parent_task_id && isExternalWorkerTask(row) && row.executor_kind === contract.executor) {
      return report('external_worker', 'await_claim');
    }
    return report('outside_tick');
  }
  if (!contract?.db) return report('unknown_type', 'verify', 'unknown');
  return report('readiness_unverified', 'verify', 'unknown');
}

async function readSnapshot(db, { id, type, queued = false }) {
  return (await db.query(snapshot, [id, type, queued, TICK_DISPATCH_EXCLUDED])).rows;
}

export async function inspectLifecycle(db, options = {}) {
  return (await readSnapshot(db, options)).map(diagnose);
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
    const [row] = await readSnapshot(db, { id });
    const item = row && classify(row);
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
