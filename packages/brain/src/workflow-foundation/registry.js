import {resolveFoundationAuth} from './notion-execution.js';
export {resolveFoundationAuth};
import {resolveStandaloneRelease,validateStandaloneInput} from './standalone-release.js';
import {standaloneWorkflows} from './standalone-source.js';
import {createRoutedTask} from '../work-routing-store.js';
import {getRelease,getReleaseGate,lockReleaseTarget} from '../lib/release-index.js';
import {digest} from '../orchestrator/commander-decision.js';
import {FOUNDATION_PROTOCOL,UUID,onlyKeys,requireFoundation,validateFoundationRuntime,validateFoundationInput,assertProfileComponent} from './contracts.js';
export const NOTION_FOUNDATION_SOURCE = 'notion_foundation';
export async function foundationTransaction(pool,key,fn){
 const db=await pool.connect();try{await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,716))',[key]);const result=await fn(db);await db.query('COMMIT');return result;}catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
}
export async function resolveFoundationRelease(db,{workflow_id,release_id},{allowPaused=false}={}){
 requireFoundation(UUID.test(workflow_id??'')&&UUID.test(release_id??''),'foundation_identity_invalid',400);
 const row=(await db.query('SELECT id,key,name,status,current_definition_version_id FROM workflows WHERE id=$1',[workflow_id])).rows[0];
 requireFoundation(row,'foundation_workflow_missing',404);
 requireFoundation(allowPaused||row.status==='active','foundation_workflow_not_active');
 const release=await getRelease(db,release_id),workflow=release.payload.workflows.find(w=>w.workflow_id===workflow_id);
 requireFoundation(workflow,'foundation_release_workflow_missing');
 const runtime=validateFoundationRuntime(workflow.payload.contract?.runtime);
 assertProfileComponent(runtime,release.payload.components);
 const target=String(release.target).split('/');
 requireFoundation(release.payload.workflows.length===1&&target.length===2&&/^[a-zA-Z0-9_.-]{1,100}$/.test(target[0])&&target[1]===row.key,'foundation_target_invalid');
 const gate=await getReleaseGate(db,release_id);
 requireFoundation(gate.deployed===true&&gate.current_observation_id,'foundation_release_not_ready');
 const expected_path=workflow.payload.activities.flatMap(ref=>{
  const activity=release.payload.activities.find(a=>a.id===ref.activity_version_id&&a.activity_id===ref.activity_id);
  requireFoundation(activity,'foundation_activity_version_missing');
  const entry={reference_id:ref.reference_id,activity_id:ref.activity_id,activity_definition_version_id:ref.activity_version_id,required:true};
  return [entry,...(activity.payload.steps??[]).filter(s=>s.step_id).map(s=>({...entry,step_id:s.step_id}))];
 });
 const definition={release_id,observation_id:gate.current_observation_id,workflow_id,workflow_definition_version_id:workflow.id,snapshot_sha256:workflow.payload_sha256,runtime_snapshot_sha256:digest({profile_ref:runtime.profile_ref,release_id,workflow_definition_version_id:workflow.id}),expected_path};
 return {row,workflow,release,runtime,definition,machine_id:target[0]};
}
export async function listFoundationCatalog(pool){
 const releases=(await pool.query(`SELECT id,payload FROM release_versions WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'workflows') w WHERE w#>>'{payload,contract,runtime,kind}'=$1) ORDER BY created_at DESC LIMIT 100`,[FOUNDATION_PROTOCOL])).rows;
 const workflows=[];
 for(const release of releases)for(const w of release.payload.workflows){
  if(w.payload.contract?.runtime?.kind!==FOUNDATION_PROTOCOL)continue;
  const item={workflow_id:w.workflow_id,release_id:release.id,workflow_definition_version_id:w.id,key:w.payload.contract.key??w.payload.key,name:w.payload.contract.name??w.payload.key,status:'blocked'};
  try{const resolved=await resolveFoundationRelease(pool,{workflow_id:w.workflow_id,release_id:release.id});Object.assign(item,{key:resolved.row.key,name:resolved.row.name,status:'ready',machine_id:resolved.machine_id,runtime:resolved.runtime});}catch(error){item.reason=error.code??'foundation_unavailable';}
  workflows.push(item);
 }
 return {workflows};
}
export async function createFoundationTask(pool,input,services={}){
 onlyKeys(input,['workflow_id','release_id','input','idempotency_key','title']);
 requireFoundation(typeof input.idempotency_key==='string'&&input.idempotency_key.length>0&&input.idempotency_key.length<=128,'foundation_idempotency_key_invalid',400);
 requireFoundation(input.title===undefined||typeof input.title==='string'&&input.title.length>0&&input.title.length<=200,'foundation_title_invalid',400);
 const coordination=services.coordination;
 const director=services.director;
 if(director)requireFoundation(services.transaction&&!coordination&&!services.notionFoundation&&!services.notionPageId
   &&!services.operatorFoundation&&!services.reviewSubscription,'foundation_source_conflict');
 const review=services.reviewSubscription;
 const directNotion=services.notionFoundation,operator=services.operatorFoundation;
 const operatorSource='operator_foundation';
 if(operator)requireFoundation(!directNotion&&!services.notionPageId&&!review&&!coordination,'foundation_source_conflict');
 const notionPageId=directNotion?.pageId??services.notionPageId;
 const notionZhPageId=directNotion?.zhPageId;
 const notionTenantId=directNotion?.tenantId??services.notionTenantId;
 const notionWorkflowKey=directNotion?.workflowKey??services.notionWorkflowKey??standaloneWorkflows['101'];
 if(directNotion)requireFoundation(!services.notionPageId&&UUID.test(directNotion.pageId??'')
  &&typeof directNotion.workflowKey==='string'
  &&(notionZhPageId===undefined||UUID.test(notionZhPageId)&&notionZhPageId!==notionPageId),'foundation_notion_binding_invalid',400);
 const notionStage=notionPageId&&Object.keys(standaloneWorkflows).find(stage=>standaloneWorkflows[stage]===notionWorkflowKey);
 if(notionPageId!==undefined)requireFoundation(UUID.test(notionPageId)&&typeof notionTenantId==='string'&&notionTenantId.length>0,'foundation_notion_binding_invalid',400);
 if(review)requireFoundation(notionPageId===undefined&&typeof review.tenant_id==='string'&&review.tenant_id.trim()
  &&review.workflow_id===input.workflow_id&&review.release_id===input.release_id,'foundation_review_binding_invalid',400);
 const nativeScope=directNotion?.nativeScope;
 const mode=directNotion?.executionMode===undefined?'auto':directNotion.executionMode;
 const environment=nativeScope?.environment??'production';
 const routing=nativeScope?{execution_mode:mode,resolved_auth_mode:resolveFoundationAuth(mode,environment)}:{};
 if(directNotion?.resolvedAuthMode!==undefined)requireFoundation(
  directNotion.resolvedAuthMode===routing.resolved_auth_mode,'foundation_auth_mode_conflict');
 if(coordination)requireFoundation(!review&&!notionPageId&&services.transaction
   &&UUID.test(coordination.request_id)&&coordination.tenant_id&&coordination.machine_id,'coordination_binding_invalid');
 const requestHash=digest(input),sourceId=director?director.sourceId:operator?'foundation:operator:'+digest({workflow:operator.workflowKey,key:input.idempotency_key})
  :coordination?'foundation:coordination:'+input.idempotency_key:review?'foundation:review:'+input.idempotency_key
  :notionPageId?'foundation:notion:'+notionPageId:'foundation:'+digest({workflow_id:input.workflow_id,key:input.idempotency_key});
 const register=async db=>{
  const existing=(await db.query("SELECT * FROM tasks WHERE payload->'foundation_request'->>'source_id'=$1 LIMIT 1",[sourceId])).rows[0];
  if(existing){requireFoundation(!director&&existing.payload.foundation_request.request_sha256===requestHash
   &&(!operator||existing.payload.source===operatorSource&&existing.payload.workflow_key===operator.workflowKey
    &&existing.tenant_id===operator.tenantId&&existing.payload.tenant_id===operator.tenantId
    &&existing.payload.operator_source_tenant_id===operator.sourceTenantId)
   &&(!existing.payload.resolved_auth_mode||existing.payload.resolved_auth_mode===routing.resolved_auth_mode)
   &&(existing.payload.execution_mode??'auto')===mode
   &&(!coordination||existing.tenant_id===coordination.tenant_id&&existing.payload.coordination_id===coordination.request_id)
   &&(!review||existing.tenant_id===review.tenant_id&&existing.payload.source==='foundation_run_review')&&(!notionPageId||existing.payload.notion_page_id===notionPageId&&existing.tenant_id===notionTenantId)
   &&(!directNotion||existing.payload.source===NOTION_FOUNDATION_SOURCE&&existing.payload.workflow_key===notionWorkflowKey
    &&existing.payload.notion_zh_page_id===notionZhPageId),'foundation_idempotency_conflict');return {task:existing,created:false};}
  if(notionPageId&&!directNotion)requireFoundation(notionStage,'foundation_notion_workflow_invalid',400);
  if(operator){
   const release=await getRelease(db,input.release_id);
   requireFoundation(release?.environment==='production','operator_foundation_release_mismatch');
   await lockReleaseTarget(db,'production',release.target);
  }
  if(nativeScope)await lockReleaseTarget(db,environment,nativeScope.machine_id+'/'+notionWorkflowKey);
  if(coordination){
   const release=await getRelease(db,input.release_id);
   requireFoundation(release?.environment==='production'&&release.target.split('/')[0]===coordination.machine_id,'coordination_release_invalid');
   await lockReleaseTarget(db,'production',release.target);
  }
  if(review){
   const release=await getRelease(db,review.release_id);
   requireFoundation(release.environment==='production'&&release.target.split('/')[0]===review.machine_id,'foundation_review_target_invalid');
   await lockReleaseTarget(db,'production',release.target);
  }
  const standalone=Boolean(notionPageId&&!directNotion);
  const fixed=standalone?await resolveStandaloneRelease(db,input,notionWorkflowKey):await resolveFoundationRelease(db,input);
  if(operator)requireFoundation(fixed.row.key===operator.workflowKey&&fixed.release.environment==='production','operator_foundation_release_mismatch');
  if(nativeScope)requireFoundation(fixed.release.environment===environment&&fixed.machine_id===nativeScope.machine_id
   &&fixed.runtime.profile_ref.repo===nativeScope.repo,'foundation_notion_scope_mismatch');
  if(directNotion)requireFoundation(fixed.row.key===notionWorkflowKey,'foundation_notion_workflow_invalid',400);
  if(standalone)validateStandaloneInput(input.input,notionStage);else validateFoundationInput(fixed.runtime,input.input);
  const metadata={...routing,...director?.metadata,commander_protocol:FOUNDATION_PROTOCOL,workflow_key:fixed.row.key,workflow_input:input.input,workflow_definition:fixed.definition,foundation_request:{source_id:sourceId,request_sha256:requestHash,machine_id:fixed.machine_id,runtime:fixed.runtime},
   ...(operator?{source:operatorSource,tenant_id:operator.tenantId,operator_source_tenant_id:operator.sourceTenantId}:{}),
   ...(directNotion?.managedBindingKey?{managed_binding_key:directNotion.managedBindingKey}:{}),
   ...(coordination?{source:'foundation_coordination',tenant_id:coordination.tenant_id,coordination_id:coordination.request_id}:{}),
   ...(nativeScope||review||coordination?{requires_native_agent:true}:{}),
   ...(review?{source:'foundation_run_review',tenant_id:review.tenant_id}:{}),
   ...(directNotion?{workflow_activities:fixed.workflow.payload.activities.map(ref=>({id:ref.slot_key,label:ref.slot_key}))}:{}),
   ...(notionPageId?{notion_page_id:notionPageId,tenant_id:notionTenantId,source:standalone?`notion_leadgen_${notionStage}`:NOTION_FOUNDATION_SOURCE}:{}),
   ...(notionZhPageId?{notion_zh_page_id:notionZhPageId}:{})};
  const createTask=services.createTask??createRoutedTask;
  const routed=await createTask(db,{source:'api',source_id:sourceId,title:input.title??fixed.row.name,description:director?.goal??'执行已发布的固定Workflow版本',requested_task_type:'workflow_dispatch',artifact_kind:'execution',mutation_intent:'none',metadata,task:{...director?.task,kind:'workflow',status:'queued',priority:'P2'}},null,{transaction:'existing'});
  const task=routed.task??routed;
  requireFoundation(task?.id&&task.payload?.commander_protocol===FOUNDATION_PROTOCOL,'foundation_task_registration_failed');
  if(operator)requireFoundation(task.payload.source===operatorSource&&task.payload.tenant_id===operator.tenantId
   &&task.payload.operator_source_tenant_id===operator.sourceTenantId&&task.payload.workflow_key===operator.workflowKey
   &&task.payload.foundation_request?.source_id===sourceId&&task.payload.foundation_request.request_sha256===requestHash,
   'foundation_idempotency_conflict');
  if(!notionPageId&&!review&&!coordination&&!operator)return {task,created:true};
  const updated=(await db.query('UPDATE tasks SET tenant_id=$2 WHERE id=$1 RETURNING *',[task.id,operator?.tenantId??coordination?.tenant_id??review?.tenant_id??notionTenantId])).rows[0];
  requireFoundation(updated?.id===task.id,operator?'foundation_operator_task_binding_failed':review?'foundation_review_binding_failed':'foundation_notion_task_binding_failed');
  return {task:updated,created:true};
 };
 if(coordination||director){
  await services.transaction.query('SELECT pg_advisory_xact_lock(hashtextextended($1,716))',[sourceId]);
  return register(services.transaction);
 }
 return foundationTransaction(pool,sourceId,register);
}
