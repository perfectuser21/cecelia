/** 复用运行终态读回；每Activity独立任务/运行账，只有匹配终态读回才返回。 */
import {randomUUID} from 'node:crypto';
import {createRoutedTask} from '../work-routing-store.js';
import {startRun} from '../lib/task-run.js';
import {normalizeCallbackStatus} from '../lib/callback-utils.js';
import {definitionDigest,requireCondition} from '../workflow-authoring/contracts.js';
import {activityInvocationPrompt} from '../orchestrator/skill-activity-adapter.js';
import {independentReviewRequest,independentReviewPrompt,independentReviewResult} from './independent-review.js';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function matchesCallback(row,runId){
 const {current_run_id,last_run_result}=row.payload;
 // 终态回调会清空 current_run_id，历史摘要可能只保留 run_id 与结果。
 if(current_run_id!=null&&current_run_id!==runId)return false;
 if(!['completed','completed_no_pr'].includes(row.status))return true;
 return last_run_result?.run_id===runId
  &&(!Object.hasOwn(last_run_result,'status')||normalizeCallbackStatus(last_run_result.status)==='completed');
}
export function createInvocationActivityExecutor(db,{task,runId,submitActivity,createTask=createRoutedTask,start=startRun,id=randomUUID,pollMs=1000}={}){
 const {envelope,request_key}=task.payload.invocation;
 const executions=new Map();
 const runChild=async(request,{signal,budget,onAgentEvent=async()=>{},onHeartbeat=async()=>{}}={},review=false)=>{
  requireCondition(request.identity.task_id===task.id&&request.identity.run_id===runId,'子Activity父身份不匹配');
  const strict=review||Boolean(envelope?.verifier&&request.contract?.validation?.kind==='independent');
  const role=review?'validator':'activity',source='skill-invocation-'+role;
  const expires=review?Date.now()+budget.max_duration_s*1000:null;
  if(strict)requireCondition(!signal?.aborted&&budget.max_duration_s>0,'子任务已取消或没有剩余时间');
  let childRunId=id();const identity=request.identity,client=await db.connect();let child;
  const binding=()=>({...identity,request_key,child_run_id:childRunId,skill:request.skill.implementation,skill_sha256:request.skill.sha256});
  try{
   await client.query('BEGIN');
   child=await createTask(client,{source:'api',source_id:`invocation-${role}:${runId}:${identity.activity}:${identity.attempt}`,title:(review?'独立核验 ':'调用活动 ')+identity.activity,
    description:review?'只读核验原件，禁止执行待验活动':'公共Runner固定单Activity，禁止自行编排',mutation_intent:'none',declared_domain:'research',artifact_kind:'execution',requested_task_type:'research',
    task:{status:'dispatched',parent_task_id:task.id,delivery_type:'artifact',phase:'exploratory',payload:{tenant_id:identity.tenant_id,current_run_id:childRunId,
     invocation_activity:binding()}}},null,{transaction:'existing'});
   if(child.deduplicated){
    const prior=child.task?.payload?.invocation_activity;
    requireCondition(prior?.child_run_id&&prior.skill_sha256===request.skill.sha256
     &&Object.entries(identity).every(([key,value])=>definitionDigest(prior[key])===definitionDigest(value)),'子Activity幂等身份冲突',409);
    childRunId=prior.child_run_id;
   }
   if(strict)requireCondition(child.task_id&&childRunId&&child.task_id!==task.id&&childRunId!==runId
     &&child.task_id!==identity.execution_task_id&&childRunId!==identity.execution_run_id,'独立核验不得复用执行身份');
   if(!child.deduplicated){
    const run=await start({taskId:child.task_id,runId:childRunId,source,context:{tenant_id:identity.tenant_id,invocation_activity:identity,parent_task_id:task.id,request_key}},{pool:client});
    requireCondition(run?.id&&(!strict||run.created!==false),'子运行账不可写',503);
    await client.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,$2,$3::jsonb)",[task.id,'invocation_'+role+'_dispatched',JSON.stringify({...identity,child_task_id:child.task_id,child_run_id:childRunId,skill:request.skill.implementation,skill_sha256:request.skill.sha256})]);
   }
   await client.query('COMMIT');
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
  const deadline=expires??Date.now()+budget.max_duration_s*1000;
  const childRef={task_id:child.task_id,run_id:childRunId};
  if(signal?.aborted||Date.now()>=deadline)throw Object.assign(Error('activity_child_abort_before_submit'),{executionStopped:false});
  // commit先预留；HTTP错误也只读回，不重复/run。
  try{if(!child.deduplicated)await submitActivity({...childRef,prompt:review?independentReviewPrompt(request,childRef):activityInvocationPrompt(request),
    task_type:'research',timeout_ms:Math.max(1,Math.floor(deadline-Date.now()))},{signal,budget,request,review,onHeartbeat});}
  catch(error){await onAgentEvent({type:'error',message:error.message,child_task_id:child.task_id,dispatch:'submitted_or_unknown'});}
  let progressAt=Date.now(),stallAt=0,heartbeatAt=Date.now();const observed=new Set();
  try{
  while(Date.now()<deadline&&!signal?.aborted){
   const row=(await db.query('SELECT status,payload,result,parent_task_id FROM tasks WHERE id=$1',[child.task_id])).rows[0];
   const run=(await db.query('SELECT run_id,status,ended_at,context FROM task_runs WHERE task_id=$1 AND run_id=$2',[child.task_id,childRunId])).rows[0];
   if(strict&&run?.ended_at){
    const context=run.context;
    requireCondition(run.run_id===childRunId&&context?.source===source&&context.parent_task_id===task.id
     &&context.tenant_id===identity.tenant_id&&context.request_key===request_key
     &&definitionDigest(context.invocation_activity)===definitionDigest(identity)
     &&row?.parent_task_id===task.id&&row.payload?.tenant_id===identity.tenant_id
     &&definitionDigest(row.payload.invocation_activity)===definitionDigest(binding())
     &&matchesCallback(row,childRunId),
    '独立核验子任务与运行账不一致');
   }
   if(run?.ended_at&&run.run_id===childRunId&&definitionDigest(run.context?.invocation_activity)===definitionDigest(identity)){
    if(run.status!=='success')throw Object.assign(Error('activity_child_failed'),{executionStopped:true});
    // callback先finishRun、再原子更新task；两份读回必须最终对齐同一child run。
    if(['completed','completed_no_pr'].includes(row?.status)&&row.payload?.last_run_result?.run_id===childRunId){
     const result=row.payload.last_run_result.result_summary;
     await onAgentEvent({type:'progress',message:'原子运行终态已独立读回',child_task_id:child.task_id,child_run_id:childRunId});
     if(strict)requireCondition(Date.now()<deadline&&!signal?.aborted,'独立核验超时或已取消');
     return {...childRef,result};
    }
   }
   const events=(await db.query('SELECT event_type,payload,created_at FROM task_events WHERE task_id=$1 ORDER BY created_at DESC LIMIT 100',[child.task_id])).rows;
   for(const event of events.reverse()){
    const type=event.payload?.type??event.event_type;
    if(!['progress','question','error'].includes(type))continue;
    const key=definitionDigest(event);if(observed.has(key))continue;observed.add(key);
    if(type==='progress')progressAt=Date.now();
    const action=await onAgentEvent({type,detail:event.payload,child_task_id:child.task_id,child_run_id:childRunId});
    if(action?.action==='abort')throw Object.assign(Error('activity_child_abort_unconfirmed'),{executionStopped:false});
   }
   if(Date.now()-progressAt>=60000&&Date.now()-stallAt>=60000){
    stallAt=Date.now();const action=await onAgentEvent({type:'stall',message:'60秒没有可验证进展',child_task_id:child.task_id,child_run_id:childRunId});
    if(action?.action==='abort')throw Object.assign(Error('activity_child_abort_unconfirmed'),{executionStopped:false});
   }
   if(Date.now()-heartbeatAt>=5000){heartbeatAt=Date.now();await onHeartbeat({stage:'waiting_child_readback',child_task_id:child.task_id,child_run_id:childRunId});}
   await wait(Math.min(pollMs,Math.max(1,deadline-Date.now())));
  }
  }catch(error){if(error.executionStopped!==true)error.executionStopped=false;throw error;}
  // 现役Bridge没有安全的停止RPC；不得假称CLI退出或重启下一Activity。
  throw Object.assign(Error(signal?.aborted?'activity_child_abort_unconfirmed':'activity_child_timeout_unconfirmed'),{executionStopped:false});
 };
 const executeSkill=async(request,options)=>{
  const child=await runChild(request,options);
  if(envelope?.verifier&&request.contract?.validation?.kind==='independent'){
   if(submitActivity.readEvidence)child.observation=await submitActivity.readEvidence(child);
   executions.set(request.identity.activity,{identity:request.identity,...child});
  }
  return child.result;
 };
 if(envelope?.verifier)executeSkill.independentReview=async(check,{signal,remaining_ms})=>{
  const request=independentReviewRequest(envelope,executions.get(check.activity),check);
  const child=await runChild(request,{signal,budget:{max_duration_s:remaining_ms/1000}},true);
  if(submitActivity.readEvidence)await submitActivity.readEvidence(child);
  return independentReviewResult(request,child);
 };
 return executeSkill;
}
