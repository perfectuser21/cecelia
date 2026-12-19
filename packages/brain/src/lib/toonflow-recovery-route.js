import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { MAP_SCOPE_VALIDATION_VERSION } from '../orchestrator/route-snapshot-authority.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const { TOONFLOW } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Use the reservation transaction's client after the original Task and Run
// locks. Only the current append-only receipt for the original base qualifies.
export async function verifyLockedToonflowRecoveryRoute({ client, task, oldRun, identity }) {
  const receiptId = task?.payload?.routing_receipt_id;
  if (typeof receiptId !== 'string' || !UUID.test(receiptId) || task.status !== 'failed'
    || task.id !== identity?.task_id || task.id !== oldRun?.task_id || oldRun.run_id !== identity.run_id
    || identity.repo !== TOONFLOW.repo || task.payload.current_run_id !== identity.run_id
    || task.payload.base_sha !== identity.old_base || task.payload.branch !== identity.branch) return null;

  const receipt = await readDispatchRoutingReceipt(client, task, { latest: true, lock: true });
  if (receipt?.superseded !== false || receipt.has_v2_run !== false
    || receipt.map_scope_validation_version !== MAP_SCOPE_VALIDATION_VERSION) return null;
  try {
    assertDispatchRoutingReceipt(task, receipt);
  } catch (error) {
    if (error?.message !== 'route_violation') throw error;
    return null;
  }
  const { rowCount } = await client.query(`
    SELECT 1 FROM work_routing_receipts other
    WHERE other.task_id=$1 AND other.id<>$2
      AND NOT EXISTS (SELECT 1 FROM work_routing_receipts successor WHERE successor.supersedes_receipt_id=other.id)
    LIMIT 1`, [task.id, receipt.id]);
  return rowCount === 0 ? receipt.id : null;
}
