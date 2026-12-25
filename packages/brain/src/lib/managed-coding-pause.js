import { SYSTEM_AUTO_TRIGGER_SOURCES } from '../alertness/escalation.js';
import { withManagedCodingAuthority } from '../execution-directory/coding-worker.js';
import { assertDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { MANAGED_CODING_LIVE_SQL } from './slot-ownership-count.js';

const pausedByCapacity = 'escalation_graceful_degrade';
const denied = new Set([
  'execution_coding_worker_unavailable', 'execution_snapshot_unavailable', 'execution_node_unavailable',
  'execution_version_stale', 'execution_grant_denied', 'coding_worker_unavailable', 'coding_repository_unavailable',
  'workspace_coding_grant_denied', 'toonflow_coding_grant_denied', 'toonflow_coding_identity_mismatch',
  'canvas_source_route_mismatch',
]);
const liveReceipt = `r.task_id = t.id AND r.id::text = t.payload->>'routing_receipt_id'
  AND NOT EXISTS (SELECT 1 FROM work_routing_receipts successor WHERE successor.supersedes_receipt_id = r.id)`;

const pausedManagedCoding = `
  t.task_type = 'codex_dev' AND t.status = 'paused' AND t.trigger_source = ANY($1::text[])
  AND t.error_message = $2 AND t.status_history->-1->>'source' = $2
  AND t.status_history->-1->>'from' IN ('queued', 'pending') AND t.status_history->-1->>'to' = 'paused'
  AND t.execution_attempts = 0 AND t.started_at IS NULL AND t.claimed_by IS NULL AND t.claimed_at IS NULL
  AND t.executor_kind IS NULL AND t.pr_url IS NULL AND t.pr_merged_at IS NULL AND COALESCE(t.result = '{}'::jsonb, true)
  AND t.payload->>'orchestrator' = 'codex-bridge' AND t.payload->>'work_kind' = 'coding_mutation'
  AND t.payload->>'branch' ~ '^cp-[A-Za-z0-9_-]{1,120}$' AND t.payload->>'base_sha' ~ '^[a-f0-9]{40}$'
  AND t.payload->>'headed_manual' IS DISTINCT FROM 'true' AND t.payload->>'parallel_worker' IS DISTINCT FROM 'true'
  AND NOT (t.payload ?| ARRAY['common_runner','headed_takeover','commander_protocol'])
  AND t.payload->>'current_run_id' IS NULL AND t.payload->>'run_id' IS NULL
  AND t.payload->>'run_status' IS NULL AND t.payload->>'last_run_result' IS NULL
  AND NOT EXISTS (SELECT 1 FROM task_runs run WHERE run.task_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM initiative_runs run WHERE run.current_task_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM task_leases lease WHERE lease.task_id = t.id AND lease.released_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM capacity_reservations capacity WHERE capacity.task_id = t.id AND capacity.status <> 'released')
  AND NOT EXISTS (SELECT 1 FROM headed_task_takeovers takeover WHERE takeover.task_id = t.id)
`;

export function hasManagedCodingCapacity(slotBudget) {
  const capacity = slotBudget?.managedCoding;
  return !slotBudget?.resourceAdmissionBlocked && slotBudget?.user?.mode !== 'team'
    && capacity?.available === true && Number.isSafeInteger(capacity.max)
    && Number.isSafeInteger(capacity.running) && capacity.running >= 0 && capacity.running < capacity.max;
}

export async function recoverPausedManagedCodingTask(pool, slotBudget, responseLevel, goalIds, {
  withAuthority = withManagedCodingAuthority,
} = {}) {
  const capacity = slotBudget.managedCoding;
  if (!hasManagedCodingCapacity(slotBudget)
    || (responseLevel !== null && responseLevel !== 'auto_recovery')) return null;

  const inputs = [SYSTEM_AUTO_TRIGGER_SOURCES, pausedByCapacity];
  const { rows } = await pool.query(`
    SELECT t.id, t.task_type, t.payload, to_jsonb(r) AS route
    FROM tasks t
    JOIN work_routing_receipts r ON ${liveReceipt}
    WHERE ${pausedManagedCoding}
      AND ($3::uuid[] IS NULL OR t.goal_id IS NULL OR t.goal_id = ANY($3::uuid[]))
    ORDER BY t.updated_at, t.id
    LIMIT 16
  `, [...inputs, goalIds ?? null]);

  for (const { route, ...task } of rows) {
    try { assertDispatchRoutingReceipt({ ...task, status: 'queued' }, route); }
    catch (error) { if (error.message === 'route_violation') continue; throw error; }
    if (task.payload.base_repo !== (route.repo.includes('/') ? route.repo : `perfectuser21/${route.repo}`)
      || route.evidence?.branch !== task.payload.branch || route.evidence?.base_sha !== task.payload.base_sha) continue;

    try {
      return await withAuthority({ pool, task, branch: task.payload.branch }, async (_authority, db) => {
        const { rows: [changed] } = await db.query(`
          UPDATE tasks t
          SET status = 'queued', error_message = NULL, updated_at = NOW(),
              status_history = t.status_history || jsonb_build_array(jsonb_build_object(
                'from', 'paused', 'to', 'queued', 'changed_at', NOW(), 'source', 'managed_coding_capacity_recovery'
              ))
          WHERE ${pausedManagedCoding} AND t.id = $3 AND t.payload = $4::jsonb
            AND EXISTS (SELECT 1 FROM work_routing_receipts r WHERE ${liveReceipt})
            AND (SELECT COUNT(*) FROM tasks WHERE ${MANAGED_CODING_LIVE_SQL}) < $5
          RETURNING t.id
        `, [...inputs, task.id, task.payload, capacity.max]);
        return changed?.id ?? null;
      });
    } catch (error) {
      if (!denied.has(error.message)) throw error;
    }
  }
  return null;
}
