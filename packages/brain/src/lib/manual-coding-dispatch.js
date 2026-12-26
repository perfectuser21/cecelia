import { readCodingSelection } from './coding-pathway-completion.js';
import { withManagedCodingAuthority } from '../execution-directory/coding-worker.js';
import { transaction } from '../execution-directory/store.js';
import { triggerCeceliaRun } from '../executor.js';
import { calculateSlotBudget } from '../slot-allocator.js';
import { hasManagedCodingCapacity } from './managed-coding-pause.js';
import { claimDispatchCandidate } from './project-dispatch.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { checkDeviceLockForManualDispatch } from './manual-dispatch-device-gate.js';
import { resolveDispatchRoute } from './dispatch-route.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { isFoundationTask } from './foundation-task-guard.js';
import { isQueuedToonflowCandidate, isQueuedWorkspaceCandidate, prepareQueuedToonflowCandidate,
  prepareQueuedWorkspaceCandidate } from './toonflow-queued-base.js';
import { restoreUnstartedCodingTask, toonflowClaimBinding } from './toonflow-dispatch-claim.js';

const denied = {status:409, body:{error:'coding_dispatch_denied'}};
const unknown = {status:503, body:{error:'dispatch_state_unknown'}};

async function eligible(pool, task, claimer) {
  const payload = task.payload;
  const selection = task.result?.coding_pathway_selection;
  if (selection !== undefined && readCodingSelection(selection)?.actor !== claimer) return false;
  if (resolveDispatchRoute(task).route !== 'managed-coding' || task.status !== 'queued' || task.claimed_by || task.claimed_at
    || task.executor_kind || task.started_at || task.pr_url || task.result?.ship_candidate || task.result?.ship_terminal
    || payload?.work_kind !== 'coding_mutation' || payload.orchestrator !== 'codex-bridge'
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(payload.routing_receipt_id ?? '')
    || !isCanonicalTaskBranch(payload.branch) || !/^[a-f0-9]{40}$/.test(payload.base_sha ?? '')
    || payload.current_run_id != null || payload.run_id != null || payload.run_status != null
    || payload.run_triggered_at != null || payload.last_run_result != null || payload.commander_protocol || payload.headed_takeover
    || isFoundationTask(task) || !task.dispatch_row_version) return false;
  const receipt = await readDispatchRoutingReceipt(pool, task, { latest:true });
  try {
    assertDispatchRoutingReceipt(task, receipt, {hasV2Run:receipt?.has_v2_run === true});
    if (receipt.evidence?.branch !== payload.branch || receipt.evidence?.base_sha !== payload.base_sha) return false;
    await withManagedCodingAuthority({ pool, task, branch:payload.branch, starting:true }, async () => {});
  } catch {
    return false;
  }
  const prepare = isQueuedToonflowCandidate(task) ? prepareQueuedToonflowCandidate
    : isQueuedWorkspaceCandidate(task) ? prepareQueuedWorkspaceCandidate : null;
  return !prepare || Boolean((await prepare(pool, task, {allowReanchor:false})).payload);
}

async function release(pool, task, claim, gate, started, rejectedRunId) {
  return transaction(pool, async db => {
    const released = started ? await restoreUnstartedCodingTask(db, task, claim, rejectedRunId)
      : (await db.query(`UPDATE tasks SET claimed_by=NULL,claimed_at=NULL WHERE id=$1 AND status='queued'
        AND claimed_by=$2 AND claimed_at=$3::timestamptz`,[task.id,claim.claimer,claim.claimStamp])).rowCount === 1;
    if (!released) return false;
    if (gate?.acquired) {
      const lock = await db.query(`UPDATE device_locks SET locked_by=NULL,locked_at=NULL,expires_at=NULL
        WHERE device_name=$1 AND locked_by=$2 AND xmin::text=$3`,
      [task.payload.device_serial,task.id,gate.acquisitionVersion]);
      if (lock.rowCount !== 1) throw Error('device_lock_changed');
    }
    return true;
  });
}

export async function dispatchManualCoding(task, pool, tag, admission) {
  const claimer = process.env.BRAIN_RUNNER_ID || `brain-tick-${process.pid}`;
  if (!await eligible(pool, task, claimer)) return denied;
  const budget = await calculateSlotBudget();
  if (!hasManagedCodingCapacity(budget)) return denied;
  const {rows:[owned]} = await claimDispatchCandidate(pool, task, claimer,
    {codingLimit:budget.managedCoding.max, directed:true});
  if (!owned) return denied;
  const claim = {claimer, claimStamp:owned.claim_stamp, receiptId:task.payload.routing_receipt_id, baseSha:task.payload.base_sha};
  let gate;
  try {
    gate = await checkDeviceLockForManualDispatch(task, tag);
  } catch {
    return await release(pool, task, claim, null, false) ? {status:503, body:{error:'device_gate_unavailable'}} : unknown;
  }
  if (gate.uncertain) return unknown;
  if (!gate.pass || !toonflowClaimBinding(claim)) {
    if (!await release(pool, task, claim, gate, false)) return unknown;
    return gate.pass ? denied : gate;
  }
  const now = tag === 'dispatch-now';
  let current;
  try {
    ({rows:[current]} = await pool.query(`UPDATE tasks SET status='in_progress',started_at=now(),updated_at=now()
    ${now ? '' : ",metadata=COALESCE(metadata,'{}'::jsonb)||'{\"manually_dispatched\":true}'::jsonb"}
    WHERE id=$1 AND claimed_by=$2 AND claimed_at=$3::timestamptz AND status='queued' AND xmin::text=$4 RETURNING *`,
    [task.id,claimer,claim.claimStamp,owned.claim_version]));
  } catch {
    // 仅清理由本请求持有且还在队列的认领。已提交的启动状态留给核对。
    return await release(pool, task, claim, gate, false) ? {status:503,body:{error:'coding_start_failed'}} : unknown;
  }
  if (!current) return await release(pool, task, claim, gate, false) ? denied : unknown;
  const result = await triggerCeceliaRun(current, {drainAdmission:admission, toonflowDispatchClaim:claim});
  if (!result.success) {
    if (!result.beforeWorker && !result.rejectedRunId) return unknown;
    if (!await release(pool, task, claim, gate, true, result.rejectedRunId)) return unknown;
    return {status:503,body:{error:result.error}};
  }
  if (result.dispatchUncertain) {
    return {status:202,body:{task_id:task.id,run_id:result.runId,execution_state:'unknown',reason:result.reason}};
  }
  return now ? {status:200,body:{success:true,taskId:task.id,runId:result.runId,executor:result.executor}}
    : {status:202,body:{task_id:task.id,title:task.title,run_id:result.runId,dispatched_at:new Date().toISOString()}};
}
