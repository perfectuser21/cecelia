import { binding, identityFields } from './managed-coding-exit-identity.js';
import { ACTIVE_CLAIM_SQL, MANAGED_DELIVERY_RETRY_LIMIT } from './managed-delivery-recovery.js';

const evidence = `
  SELECT t.id,t.status,t.task_type,t.executor_kind,t.claimed_by,t.claimed_at::text,
    jsonb_build_object('current_run_id',t.payload->'current_run_id','branch',t.payload->'branch',
      'base_repo',t.payload->'base_repo') AS payload, r.context->'coding_launch' AS coding_launch,
    t.result->'ship_candidate' @> jsonb_build_object('task_id',t.id,'current_run_id',r.run_id,
      'actor',t.claimed_by,'repo',r.context#>>'{coding_launch,repo}') AS candidate_matches,
    r.status='running' AND r.ended_at IS NULL AS open_run,
    r.result->'managed_coding_exit' AS receipt,
    EXISTS(SELECT 1 FROM task_leases l WHERE ${ACTIVE_CLAIM_SQL}) AS lease_valid, events.*
  FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
  CROSS JOIN LATERAL (
    SELECT count(*) FILTER (WHERE event_type='managed_delivery_deferred')::int AS deferred_count,
      bool_or(event_type='managed_delivery_rejected') AS rejected,
      (array_agg(payload->>'code' ORDER BY event_type='managed_delivery_rejected' DESC, created_at DESC)
        FILTER (WHERE event_type IN ('managed_delivery_deferred','managed_delivery_rejected')))[1] AS reason,
      array_agg(payload->>'deferred_count') FILTER (WHERE event_type='managed_delivery_recovery_attempt') AS attempts
    FROM task_events WHERE task_id=t.id AND event_type IN
      ('managed_delivery_deferred','managed_delivery_rejected','managed_delivery_recovery_attempt')
  ) events
  WHERE t.id=ANY($1::uuid[]) AND t.status='in_progress' AND t.task_type='codex_dev'
    AND t.executor_kind='external-worker'`;

async function observe(pool, row, inspect) {
  const identity = binding(row, { allowCandidate: true });
  if (!identity) return null;
  const matches = receipt => identityFields.every(key => receipt?.[key] === identity[key]);
  const saved = row.receipt;
  if (saved != null) {
    const legacy = !Object.hasOwn(saved, 'schema_version') && !Object.hasOwn(saved, 'status');
    if ((legacy || (saved.schema_version === 'fleet-coding-inspect/v1' && saved.status === 'exited'))
      && matches(saved) && saved.claimed_by === row.claimed_by && saved.claimed_at === row.claimed_at
      && saved.retry_safe === false && Number.isInteger(saved.exit_code) && saved.exit_code !== 0) return 'exited';
    return null;
  }
  if (!inspect || !row.open_run) return null;
  try {
    const { inspectManagedCodingRun } = await import('../execution-directory/coding-worker.js');
    const live = await inspectManagedCodingRun({ pool, ...identity });
    return live?.schema_version === 'fleet-coding-inspect/v1' && matches(live) ? live.status : null;
  } catch {
    return null;
  }
}

function describe(row, processState) {
  const { deferred_count, lease_valid } = row;
  const retry_exhausted = deferred_count >= MANAGED_DELIVERY_RETRY_LIMIT;
  const result = (state, reason, action) => ({ state, worker_status: processState ?? 'unconfirmed',
    reason, action, deferred_count, lease_valid, retry_exhausted });
  if (processState === 'running') return result('working', 'WORKER_RUNNING', '等待原进程退出');
  if (processState !== 'exited') return result('unconfirmed', 'WORKER_UNCONFIRMED', '核实原运行与进程回执');
  if (!row.candidate_matches) {
    return result('needs_attention', 'CANDIDATE_UNCONFIRMED', '核对原认领、运行和交付候选');
  }
  if (row.rejected) return result('needs_attention', row.reason ?? 'DELIVERY_REJECTED',
    '由原负责人核对候选、合并状态及必需检查');
  if (retry_exhausted) return result('needs_attention', row.reason ?? 'RETRY_LIMIT',
    '验收次数已用尽，核实原单交付证据及授权');
  if (row.attempts?.includes(String(deferred_count))) {
    return result('needs_attention', 'RECOVERY_UNCONFIRMED', '查证在途验收结果，禁止重复接续');
  }
  if (!lease_valid) {
    return result('needs_attention', row.reason ?? 'LEASE_REQUIRED', '缺少有效原租约，禁止接续');
  }
  return result('exited_pending_delivery', row.reason ?? 'DELIVERY_PENDING', '核对原候选交付证据');
}

export async function attachManagedDelivery(pool, tasks, { inspect = false } = {}) {
  const targets = new Map(tasks.filter(t => t.status === 'in_progress'
    && (!t.task_type || t.task_type === 'codex_dev')
    && (!t.executor_kind || t.executor_kind === 'external-worker')).map(t => [t.id, t]));
  if (!targets.size) return;
  const { rows } = await pool.query(evidence, [[...targets.keys()]]);
  for (const row of rows) {
    const task = targets.get(row.id);
    task.managed_delivery = describe(row, await observe(pool, row, inspect));
  }
}
