/** 复用现有派发/回执进程；未知派发不重发，回执先核身份和结构再允许完成。 */
import { definitionDigest, requireCondition } from '../workflow-authoring/contracts.js';
import { assertSkillEnvelope,validateSkillReceipt,invocationPrompt,runSkillInvocation } from '../orchestrator/skill-activity-adapter.js';
import { isStudioInvocation, matchesInvocationRelease, probeInvocationRuntime } from './resolve.js';
import { startRun } from '../lib/task-run.js';
import { normalizeCallbackStatus } from '../lib/callback-utils.js';
import {normalizeSpan,writeSpans} from '../lib/span-ingestion.js';
import {invocationSlotInputs} from '../workflow-authoring/execution-ledger.js';
import {requireCandidateEnvironment,readCandidateOwner} from '../workflow-authoring/assembly-orchestration.js';
export function invocationBridgeRequired(task){
  if(!task?.payload?.invocation&&!task?.payload?.invocation_activity)return false;
  requireCondition(task.task_type==='research','调用任务类型与固定transport不匹配',409);
  return true;
}
export async function assertInvocationAuthority(db,inv,{probeRuntime=probeInvocationRuntime}={}){
  const e=inv.envelope;assertSkillEnvelope(e);
  requireCondition(e.tenant_id===inv.tenant_id&&definitionDigest(e.target)===definitionDigest(inv.target),'调用租户或目标不匹配');
  if(e.mode==='candidate'){
    const row=(await db.query('SELECT payload,result,status FROM tasks WHERE id=$1',[e.authoring_task_id])).rows[0];
    requireCondition(row?.payload?.workflow_authoring===true&&(row.payload.tenant_id??'default')===e.tenant_id
      &&!['cancelled','failed'].includes(row.status)
      &&definitionDigest(row.result?.workflow_authoring?.outputs?.compose?.definition)===e.compose_sha256,'候选授权或组装摘要已撤销',409);
    if(e.candidate_trace){
      await requireCandidateEnvironment(db);
      const owner=await readCandidateOwner(db,e.authoring_task_id,row.result.workflow_authoring.outputs.compose.definition,e.tenant_id);
      const selected={...owner,slots:owner.slots.filter(s=>e.activities.some(a=>a.key===s.slot_key))};
      requireCondition(definitionDigest(selected)===definitionDigest(e.candidate_trace),'候选冻结owner已变化',409);
    }
  }else{
    const {getRelease,getReleaseGate}=await import('../lib/release-index.js');
    requireCondition(e.release_id&&(await getReleaseGate(db,e.release_id)).deployed,'发布资格已失效',409);
    if(e.verifier){
      const release=await getRelease(db,e.release_id);
      requireCondition(matchesInvocationRelease(release,e),'调用定义或技能与原发布清单不符',409);
    }
  }
  const ids=e.activities.map(a=>a.implementation.skill_id).filter(Boolean);
  const active=ids.length?(await db.query("SELECT id FROM skill_registry WHERE id=ANY($1::uuid[]) AND status='active'",[ids])).rows:[];
  requireCondition(ids.every(id=>active.some(a=>a.id===id)),'Skill 已停用',409);
  const dependencies=e.activities.flatMap(a=>a.warehouse_dependencies??[]);
  if(dependencies.length){
    const live=(await db.query('SELECT id FROM warehouse_items WHERE id=ANY($1::uuid[]) AND active',[dependencies.map(d=>d.item_id)])).rows;
    requireCondition(dependencies.every(d=>live.some(v=>v.id===d.item_id)),'仓库资源已停用',409);
  }
  requireCondition((await probeRuntime({envelope:e})).ready,'执行体离线或资源不足',409);
}
export async function prepareInvocationDispatch(db,task,proposedRunId,options={}){
  if(!task.payload?.invocation)return null;
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    const row=(await client.query('SELECT id,payload,status FROM tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];
    const inv=row?.payload?.invocation;requireCondition(inv,'调用记录缺失',409);
    if(inv.dispatch){await client.query('COMMIT');return {runId:inv.dispatch.run_id,already:true};}
    requireCondition(['queued','in_progress','dispatched'].includes(row.status),'调用不是可执行状态',409);
    const studio=isStudioInvocation(inv.envelope);
    if(studio)requireCondition(definitionDigest(inv)===definitionDigest(task.payload.invocation),'调用与登记版本不符',409);
    await assertInvocationAuthority(client,inv,options);
    const run=await startRun({taskId:task.id,runId:proposedRunId,source:'skill-invocation',context:{tenant_id:inv.tenant_id,target:inv.target,input_sha256:inv.input_sha256,envelope_sha256:inv.envelope.envelope_sha256,
      ...(inv.envelope.candidate_trace?{candidate_trace:inv.envelope.candidate_trace,workflow_id:inv.envelope.candidate_trace.workflow_id}:{})}},{pool:client});
    requireCondition(run?.id,'运行账不可写，禁止派发',503);
    const dispatch={run_id:proposedRunId,at:new Date().toISOString(),state:'submitted_or_unknown'};
    await client.query("UPDATE tasks SET payload=jsonb_set(payload,'{invocation,dispatch}',$2::jsonb),updated_at=NOW() WHERE id=$1",[task.id,JSON.stringify(dispatch)]);
    await client.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_dispatch_reserved',$2::jsonb)",[task.id,JSON.stringify({actor:'brain',run_id:proposedRunId,target:inv.target,tenant_id:inv.tenant_id,input_sha256:inv.input_sha256,envelope_sha256:inv.envelope.envelope_sha256})]);
    await client.query('COMMIT');return {runId:proposedRunId,already:false,envelope:inv.envelope,...(studio?{studio}:{})};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
}
export function invocationTaskPrompt(task,runId){
  return task.payload?.invocation?invocationPrompt(task.payload.invocation.envelope,task.id,runId):null;
}
async function writeObservedCandidateSpans(client,inv,receipt,taskId,runId){
  const e=inv.envelope,trace=e.candidate_trace;if(!trace)return;
  await requireCandidateEnvironment(client);
  const run=(await client.query('SELECT started_at,clock_timestamp() AS observed_at FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,runId])).rows[0];
  requireCondition(run,'缺少真实运行账，禁止写候选span',503);
  const inputs=invocationSlotInputs(e,receipt),receiptHash=definitionDigest(receipt);
  const rows=e.activities.map((activity,index)=>{
    const slot=trace.slots.find(s=>s.slot_key===activity.key);requireCondition(slot,'候选slot缺少固定映射');
    // 本transport只观察完整Activity产物；不把合同里的Step声明合成成功span。
    return normalizeSpan({run_id:runId,workflow_id:trace.workflow_id,activity_id:slot.activity_id,
      started_at:run.started_at,ended_at:run.observed_at,executor_kind:'agent',executor_id:'codex-bridge',outcome:'pass',
      occurrence_key:`authoring:${activity.key}`,evidence:{protocol:'authoring-candidate-span-v1',timing_scope:'invocation_envelope_window',
        tenant_id:inv.tenant_id,task_id:taskId,slot_key:activity.key,envelope_sha256:e.envelope_sha256,receipt_sha256:receiptHash,
        workflow_definition_version_id:trace.workflow_definition_version_id,activity_definition_version_id:slot.activity_definition_version_id,
        input_sha256:inputs[index].input_sha256,skill_sha256:activity.skill_sha256,outputs:receipt.activities[index].outputs}},index);
  });
  await writeSpans(client,rows,{transactionClient:client});
}
export async function guardInvocationCallback(db,{task_id,run_id,status,result}){
  const row=(await db.query('SELECT id,payload,status FROM tasks WHERE id=$1',[task_id])).rows[0];
  const inv=row?.payload?.invocation;if(!inv)return null;
  requireCondition(run_id&&inv.dispatch?.run_id===run_id,'调用 run 身份不匹配',409);
  if(!['completed','completed_no_pr'].includes(normalizeCallbackStatus(status)))return null;
  const receipt=validateSkillReceipt(inv.envelope,result,task_id,run_id);
  const proof=(await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='invocation_runner_finalized' AND payload->>'run_id'=$2 ORDER BY created_at DESC LIMIT 1",[task_id,run_id])).rows[0]?.payload;
  requireCondition(proof?.status==='completed'&&proof.envelope_sha256===inv.envelope.envelope_sha256
    &&proof.receipt_sha256===definitionDigest(receipt),'缺少匹配的公共Runner终态证明',409);
  // 结构合法的真实执行回执进入原任务及事件账；相同回执重放不覆盖结果。
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`invocation-result:${task_id}:${run_id}`]);
    const prior=(await client.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='invocation_result_verified' AND payload->>'run_id'=$2 LIMIT 1",[task_id,run_id])).rows[0];
    const digest=definitionDigest(receipt);
    if(prior)requireCondition(prior.payload.receipt_sha256===digest,'同一 run 回执内容冲突',409);
    else{
      await writeObservedCandidateSpans(client,inv,receipt,task_id,run_id);
      await client.query("UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('skill_invocation',$2::jsonb) WHERE id=$1",[task_id,JSON.stringify(receipt)]);
      const inputs=invocationSlotInputs(inv.envelope,receipt);
      for(const [index,activity]of receipt.activities.entries())await client.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_activity_completed',$2::jsonb)",[task_id,JSON.stringify({actor:isStudioInvocation(inv.envelope)?'native-agent':'codex-bridge',run_id,tenant_id:inv.tenant_id,target:inv.target,input_sha256:inv.input_sha256,
        envelope_sha256:inv.envelope.envelope_sha256,slot_input_sha256:inputs[index].input_sha256,...activity})]);
      await client.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_result_verified',$2::jsonb)",[task_id,JSON.stringify({actor:'brain',run_id,tenant_id:inv.tenant_id,target:inv.target,input_sha256:inv.input_sha256,envelope_sha256:inv.envelope.envelope_sha256,receipt_sha256:digest})]);
    }
    await client.query('COMMIT');return receipt;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
}

/** 原调用账保持唯一；公共Runner全部交换先落事件，子callback永不决定父状态。 */
export async function runInvocationActivities(db,task,runId,options={}){
  const inv=task.payload.invocation;
  const onEvent=async event=>{
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_runner_event',$2::jsonb)",[task.id,JSON.stringify({actor:'shared-runner',request_key:inv.request_key,target:inv.target,...event})]);
    await options.onEvent?.(event);
  };
  const validator=options.executeSkill?.independentReview??options.validator;
  const result=await runSkillInvocation(inv.envelope,task.id,runId,{...options,validator,onEvent});
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'invocation_runner_finalized',$2::jsonb)",[task.id,JSON.stringify({actor:'shared-runner',run_id:runId,tenant_id:inv.tenant_id,request_key:inv.request_key,target:inv.target,
    input_sha256:inv.input_sha256,envelope_sha256:inv.envelope.envelope_sha256,status:result.runtime.status,receipt_sha256:result.receipt?definitionDigest(result.receipt):null,runtime:result.runtime})]);
  return result;
}

/** 父控制器没有OS子进程；只有固定身份与真实运行账一致才归公共Runner管理。 */
export async function reconcileInvocationLiveness(db,task,{entry}={}){
  const inv=task.payload?.invocation,e=inv?.envelope,runId=inv?.dispatch?.run_id;
  try{
    if(task.task_type!=='research'||inv?.protocol!=='invocation-request-v1'||inv.runner!=='shared-activity-runner'
      ||!runId||task.payload.current_run_id!==runId||e?.runner_policy?.protocol!=='skill-invocation-runner-v1')return null;
    assertSkillEnvelope(e);
    if(e.tenant_id!==inv.tenant_id||e.input_sha256!==inv.input_sha256||definitionDigest(e.target)!==definitionDigest(inv.target))return null;
  }catch{return null;}
  const run=(await db.query('SELECT run_id,status,ended_at,context FROM task_runs WHERE task_id=$1 AND run_id=$2',[task.id,runId])).rows[0];
  try{
    const c=run?.context;
    if(run?.run_id!==runId||c?.source!=='skill-invocation'||c.tenant_id!==inv.tenant_id
      ||c.input_sha256!==e.input_sha256||c.envelope_sha256!==e.envelope_sha256||definitionDigest(c.target)!==definitionDigest(e.target))return null;
  }catch{return null;}
  if(entry?.source==='shared-activity-runner'&&entry.runId===runId&&typeof entry.invocationController?.then==='function')return {verdict:'alive',run_id:runId};
  // Brain重启后Promise不能恢复；旧child仍可能运行。只隔离父任务，保留运行账，不清claim、不回队。
  const detail={actor:'shared-runner',run_id:runId,tenant_id:inv.tenant_id,request_key:inv.request_key,
    envelope_sha256:e.envelope_sha256,reason:'invocation_controller_lost',execution_unknown:true,recovery_mode:'readback_only'};
  await db.query(`WITH changed AS (
    UPDATE tasks SET status='blocked',blocked_at=NOW(),blocked_reason='needs_review',blocked_detail=$4::jsonb,updated_at=NOW()
    WHERE id=$1 AND status='in_progress' AND payload->>'current_run_id'=$2
      AND payload#>>'{invocation,dispatch,run_id}'=$2 AND payload#>>'{invocation,envelope,envelope_sha256}'=$3 RETURNING id
  ) INSERT INTO task_events(task_id,event_type,payload) SELECT id,'invocation_runner_interrupted',$4::jsonb FROM changed`,
  [task.id,runId,e.envelope_sha256,JSON.stringify(detail)]);
  return {verdict:'unknown',run_id:runId,reason:detail.reason};
}
