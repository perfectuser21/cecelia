import {isDeepStrictEqual} from 'node:util';
import {investigationAccess} from '../../scripts/native-agent/investigation.mjs';
import {codingInvestigationReceipt} from './coding-investigation-relay.js';
import {nativeAgentReceipt} from './native-agent-protocol.js';
import {nativeHasResources} from './native-agent-review.js';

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
  const error=receipt.error??'native_agent_preflight_rejected';
  const origin=await codingInvestigationReceipt(db,task);
  const investigation=binding.investigation;
  if (!origin?.coding_investigation || !investigation || origin.child_id || origin.receipt_id!==investigation.receipt_id
      || origin.source_id!==investigation.source_id || !isDeepStrictEqual(origin.coding_investigation,investigation.origin)) unconfirmed();

  const expected={task_id:task.id,run_id:request.run_id,input_digest:request.input_digest,
    request_nonce:request.request_nonce,host:binding.host};
  const context={...expected,resource_bound:false,account_ref:request.account_ref,investigation};
  const settlement={...expected,protocol:'native-agent-resource-settlement/v1',basis:'not-started',devices:[]};
  const saved=await db.query(`
    UPDATE task_runs AS prior SET result=prior.result||jsonb_build_object('native_agent_preflight_receipt',$3::jsonb),updated_at=NOW()
     WHERE prior.task_id=$1 AND prior.run_id=$2 AND prior.status='failed' AND prior.ended_at IS NOT NULL
       AND prior.context->>'source'='native-agent' AND prior.context->'native_agent'=$4::jsonb
       AND prior.result->>'actor'='native-agent' AND prior.result->'native_agent_resource_settlement'=$5::jsonb
       AND prior.error_message=$6 AND NOT (prior.result ? 'native_agent_preflight_receipt')
       AND NOT EXISTS (SELECT 1 FROM device_locks WHERE locked_by=prior.task_id::text)
       AND NOT EXISTS (SELECT 1 FROM tasks WHERE parent_task_id=prior.task_id)
       AND NOT EXISTS (SELECT 1 FROM task_runs other WHERE other.task_id=prior.task_id AND other.id<>prior.id
         AND (other.ended_at IS NULL OR (other.context->>'source'='native-agent'
           AND NOT COALESCE(other.result ? 'native_agent_preflight_receipt',false))))
    RETURNING prior.id`,[task.id,request.run_id,JSON.stringify(receipt),context,settlement,error]);
  if (saved.rowCount!==1) unconfirmed();

  const {rows}=await db.query(`
    UPDATE tasks SET result=result-'native_agent',payload=payload-'native_agent_run_id'-'run_id'-'provider',
           error_message=NULL,executor_kind=NULL,updated_at=NOW()
     WHERE id=$1 AND status='queued' AND result#>>'{native_agent,request,run_id}'=$2 RETURNING *`,[task.id,request.run_id]);
  if (rows.length!==1) unconfirmed();
  return rows[0];
}
