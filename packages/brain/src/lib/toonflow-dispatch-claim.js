import { HAS_ANY_RUN_SQL } from '../orchestrator/preflight/base-sha-reanchor.js';
import { withNativeAgentMutationGuard } from './native-agent-task-control.js';
import { isQueuedToonflowCandidate } from './toonflow-queued-base.js';

export const TOONFLOW_CLAIM_UNCONFIRMED = 'toonflow_dispatch_claim_unconfirmed';
const RUN_KEYS = ['current_run_id', 'run_id', 'run_status', 'run_triggered_at', 'last_run_result'];

export function toonflowClaimBinding(claim) {
  const { claimer, claimStamp, receiptId, baseSha } = claim ?? {};
  if (typeof claimer !== 'string' || !claimer.trim()
    || typeof claimStamp !== 'string' || !Number.isFinite(Date.parse(claimStamp))
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receiptId ?? '')
    || !/^[a-f0-9]{40}$/.test(baseSha ?? '')) return null;
  return [claimer, claimStamp, receiptId, baseSha];
}

export function toonflowClaimPredicate(start) {
  return `claimed_by = $${start} AND claimed_at = $${start + 1}::timestamptz
    AND payload->>'routing_receipt_id' = $${start + 2} AND payload->>'base_sha' = $${start + 3}`;
}

export async function reserveToonflowCodingRun(db, task, runId, claim) {
  if (!isQueuedToonflowCandidate(task)) return false;
  return reserveClaimedCodingRun(db, task, runId, claim);
}

export async function reserveClaimedCodingRun(db, task, runId, claim) {
  const binding = toonflowClaimBinding(claim);
  if (!binding || task.payload.current_run_id === runId) return false;
  return withNativeAgentMutationGuard(db, task.id, async client => {
    const result = await client.query(`
      UPDATE tasks SET executor_kind = 'external-worker',
        payload = payload || jsonb_build_object('current_run_id',$2::text,'run_status','triggered','run_triggered_at',NOW()),
        updated_at = NOW()
      WHERE id=$1 AND task_type='codex_dev' AND status='in_progress' AND ${toonflowClaimPredicate(3)}
        AND payload IS NOT DISTINCT FROM $7::jsonb AND executor_kind IS NOT DISTINCT FROM $8::text`,
    [task.id, runId, ...binding, task.payload, task.executor_kind ?? null]);
    return result.rowCount === 1;
  });
}

/** Call only before transport or with a protocol rejection proving the exact reserved run did not start. */
export async function restoreUnstartedToonflowTask(db, task, claim, rejectedRunId = null) {
  if (!isQueuedToonflowCandidate(task)) return false;
  return restoreUnstartedCodingTask(db, task, claim, rejectedRunId);
}

export async function restoreUnstartedCodingTask(db, task, claim, rejectedRunId = null) {
  const binding = toonflowClaimBinding(claim);
  if (!binding || task.executor_kind != null
    || RUN_KEYS.some(key => task.payload[key] != null)) return false;
  return withNativeAgentMutationGuard(db, task.id, async client => {
    const { rows: [history] } = await client.query(HAS_ANY_RUN_SQL, [task.id]);
    if (history?.has_any_run !== false) return false;
    const result = await client.query(`
      UPDATE tasks SET status='queued', claimed_by=NULL, claimed_at=NULL, started_at=NULL, executor_kind=NULL,
        payload=$2::jsonb, updated_at=NOW()
      WHERE id=$1 AND task_type='codex_dev' AND status='in_progress' AND ${toonflowClaimPredicate(3)}
        AND pr_url IS NULL AND pr_merged_at IS NULL AND NOT COALESCE(result ?| ARRAY['ship_candidate','ship_terminal'], false)
        AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=$1)
        AND (
          ($7::text IS NULL AND executor_kind IS NULL AND payload = $2::jsonb)
          OR ($7::text IS NOT NULL AND executor_kind='external-worker' AND payload->>'current_run_id'=$7
            AND payload->>'run_status'='triggered' AND payload->>'run_triggered_at' IS NOT NULL
            AND payload - ARRAY['current_run_id','run_status','run_triggered_at']
                = $2::jsonb - ARRAY['current_run_id','run_status','run_triggered_at'])
        )`,
    [task.id, task.payload, ...binding, rejectedRunId]);
    return result.rowCount === 1;
  });
}
