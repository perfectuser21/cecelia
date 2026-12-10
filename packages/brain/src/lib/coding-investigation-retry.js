import {isDeepStrictEqual} from 'node:util';
import {investigationAccess} from '../../scripts/native-agent/investigation.mjs';
import {codingInvestigationReceipt} from './coding-investigation-relay.js';
import {nativeAgentReceipt} from './native-agent-protocol.js';
import {nativeHasResources} from './native-agent-review.js';
import {recordRejectedInvestigationPreflight} from './task-run.js';

function unconfirmed() {
  throw Error('native_agent_investigation_retry_unconfirmed');
}

// 调用者已锁住 Task。只在旧尝试确实未启动时交回原队列；TaskRun 始终保留。
export async function releaseRejectedInvestigation(db,task) {
  const binding=task.result?.native_agent;
  const request=binding?.request;
  if (binding?.protocol!=='native-agent-binding/v1' || request?.task_id!==task.id
      || request.access!==investigationAccess || request.department!=='coding-investigation' || request.role!=='research'
      || task.payload?.run_id!==request.run_id || task.payload?.native_agent_run_id!==request.run_id
      || nativeHasResources(binding) || binding.cancel_requested || task.result.coding_investigation_delivery) unconfirmed();
  const receipt=nativeAgentReceipt(binding,binding.receipt);
  if (receipt.status!=='rejected' || receipt.launch_state!=='not_started') unconfirmed();
  const origin=await codingInvestigationReceipt(db,task);
  const investigation=binding.investigation;
  if (!origin?.coding_investigation || !investigation || origin.child_id || origin.receipt_id!==investigation.receipt_id
      || origin.source_id!==investigation.source_id || !isDeepStrictEqual(origin.coding_investigation,investigation.origin)) unconfirmed();

  const saved=await recordRejectedInvestigationPreflight(
    {taskId:task.id, request, host:binding.host, investigation, receipt}, {transactionClient:db});
  if (!saved) unconfirmed();

  const {rows}=await db.query(`
    UPDATE tasks SET result=result-'native_agent',payload=payload-'native_agent_run_id'-'run_id'-'provider',
           error_message=NULL,executor_kind=NULL,updated_at=NOW()
     WHERE id=$1 AND status='queued' AND result#>>'{native_agent,request,run_id}'=$2 RETURNING *`,[task.id,request.run_id]);
  if (rows.length!==1) unconfirmed();
  return rows[0];
}
