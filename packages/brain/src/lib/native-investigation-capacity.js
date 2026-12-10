import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../execution-directory/store.js';
import {releaseRejectedInvestigation} from './coding-investigation-retry.js';
import {investigationTransport,validInvestigationCapacityReceipt} from './managed-investigation-transport.js';
import {finishRun} from './task-run.js';

export const capacityReason='native_agent_investigation_waiting_resources';
const retryMs=60000;
const uncertain=()=>Error('native_agent_binding_changed');

export function isCapacityReceipt(binding,value) {
  return Boolean(binding.investigation && binding.host?.transport===investigationTransport
    && validInvestigationCapacityReceipt(binding.host,binding.request,value));
}

export async function deferInvestigation(db,id,now) {
  const retryAt=new Date(now+retryMs).toISOString();
  await db.query(`UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL,error_message=$2::text,
    payload=jsonb_set(COALESCE(payload,'{}'::jsonb),'{next_run_at}',to_jsonb($3::text)),updated_at=NOW()
    WHERE id=$1 AND status IN ('queued','in_progress') AND result->'native_agent' IS NULL`,[id,capacityReason,retryAt]);
}

export function capacityWaitResult(taskId,runId) {
  return {success:false,wait:true,taskStateHandled:true,taskId,runId,reason:capacityReason};
}

// 已签名等待只说明该次请求没有派生。保留原运行及容量预约，后续只检查或重送原输入。
export async function recordCapacityWait(db,task,binding,receipt,now) {
  const wait={receipt,retry_at_ms:Math.min(now+retryMs,binding.request.deadline_ms)};
  const saved=await db.query(`UPDATE tasks SET result=jsonb_set(result,'{native_agent,capacity_wait}',$4::jsonb),updated_at=NOW()
    WHERE id=$1 AND status='in_progress' AND result#>'{native_agent,request}'=$2::jsonb
      AND result#>'{native_agent,host}'=$3::jsonb AND jsonb_typeof(result#>'{native_agent,cancel_requested}')='boolean'
      AND NOT ((result->'native_agent') ?| ARRAY['receipt','frozen','actual_cli_model'])
      AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id=tasks.id AND r.run_id=$2::jsonb->>'run_id'
        AND r.status='running' AND r.ended_at IS NULL AND r.context->>'source'='native-agent'
        AND r.context#>'{native_agent,host}'=$3::jsonb
        AND r.context#>>'{native_agent,request_nonce}'=$2::jsonb->>'request_nonce'
        AND r.context#>>'{native_agent,input_digest}'=$2::jsonb->>'input_digest')`,[task.id,binding.request,binding.host,wait]);
  if(saved.rowCount!==1)throw uncertain();
  return capacityWaitResult(task.id,binding.request.run_id);
}

// 同一轮等待只准一位观察者重送。取消与尚未到期的重送在同一任务行锁上排序。
export async function retryManagedInvestigation(pool,task,binding,send,now) {
  const dispatched=await transaction(pool,async db=>{
    const current=(await db.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];
    const live=current?.result?.native_agent;
    if(current?.status!=='in_progress'||!live||live.receipt||!isDeepStrictEqual(live.request,binding.request)
      ||!isDeepStrictEqual(live.host,binding.host)||!isDeepStrictEqual(live.capacity_wait,binding.capacity_wait)
      ||live.cancel_requested && now<live.request.deadline_ms)throw uncertain();
    // 本轮票据变化使已排队的旧观察者失效，即便它的 inspect 也曾读到 not_found。
    if(live.capacity_wait){
      const claimed={...live.capacity_wait,retry_at_ms:now+retryMs,attempt:(live.capacity_wait.attempt??0)+1};
      await db.query("UPDATE tasks SET result=jsonb_set(result,'{native_agent,capacity_wait}',$2::jsonb) WHERE id=$1",[task.id,claimed]);
    }
    try{return {receipt:await send(live.host,live.request)};}
    catch(error){return {error};}
  });
  if('error' in dispatched)throw dispatched.error;
  return dispatched.receipt;
}

export async function settleExpiredCapacity(pool,task,binding,receipt,now) {
  let event;
  const outcome=await transaction(pool,async db=>{
    const current=(await db.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];
    const live=current?.result?.native_agent;
    if(current?.status!=='in_progress'||!live||live.receipt||!isCapacityReceipt(live,live.capacity_wait?.receipt)
      ||!isDeepStrictEqual(live.request,binding.request)||!isDeepStrictEqual(live.host,binding.host)
      ||live.request.deadline_ms>now)throw uncertain();
    const r=live.request,cancelled=live.cancel_requested===true;
    const lease=await db.query(`UPDATE task_leases l SET released_at=clock_timestamp(),release_reason=$3
      FROM task_runs nr WHERE l.task_id=$1 AND l.source='brain' AND l.claimer IS NULL AND l.released_at IS NULL
        AND nr.task_id=l.task_id AND nr.run_id=$2 AND nr.ended_at IS NULL AND l.claimed_at>=nr.started_at`,
      [task.id,r.run_id,'native_agent_capacity_not_started']);
    if(lease.rowCount!==1)throw uncertain();
    const result={actor:'native-agent',native_agent_resource_settlement:{protocol:'native-agent-resource-settlement/v1',
      basis:'not-started',task_id:task.id,run_id:r.run_id,input_digest:r.input_digest,request_nonce:r.request_nonce,host:live.host,devices:[]},
      native_agent_capacity_wait:live.capacity_wait.receipt};
    if(cancelled)result.native_agent_preflight_receipt=receipt;
    const finished=await finishRun({runId:r.run_id,status:cancelled?'cancelled':'failed',error:receipt.error,result},
      {pool:db,strict:true,emit:async(...args)=>{event=args;}});
    if(!finished.updated)throw uncertain();
    if(cancelled){
      await db.query(`UPDATE tasks SET status='cancelled',claimed_by=NULL,claimed_at=NULL,
        result=jsonb_set(result,'{native_agent}',$2::jsonb),updated_at=NOW() WHERE id=$1`,[task.id,{...live,receipt}]);
      return {success:true,taskTerminal:true,status:'cancelled',runId:r.run_id,taskId:task.id};
    }
    const next=(await db.query(`UPDATE tasks SET status='queued',result=jsonb_set(result,'{native_agent,receipt}',$2::jsonb)
      WHERE id=$1 RETURNING *`,[task.id,receipt])).rows[0];
    await releaseRejectedInvestigation(db,next);
    await deferInvestigation(db,task.id,now);
    return capacityWaitResult(task.id,r.run_id);
  });
  if(event)await (await import('../event-bus.js')).emit(...event);
  return outcome;
}
