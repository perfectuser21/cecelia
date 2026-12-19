import {eligibleCoordinationTasks} from './coordination-runtime.js';
import {attachRunInsights} from './run-memory.js';
import {getCurrentResponseLevel} from '../alertness/escalation.js';
import {randomUUID} from 'node:crypto';
import {startRun} from '../lib/task-run.js';
import {getRelease} from '../lib/release-index.js';
import {digest} from '../orchestrator/commander-decision.js';
import {FOUNDATION_PROTOCOL,UUID,onlyKeys,requireFoundation,validateFoundationInput,parseFoundationProfile,preparedFoundationRun} from './contracts.js';
import {foundationTransaction,resolveFoundationRelease,resolveFoundationAuth,NOTION_FOUNDATION_SOURCE} from './registry.js';
import {standaloneWorkerSourceList} from './standalone-source.js';
import {SKILL_DELIVERIES_MODE} from './workflow-result.js';
export const allAgentActivities=contract=>contract.activities.every(activity=>activity.runtime.executor_kind==='agent');
export function validateMachineRequest(input,keys){onlyKeys(input,keys);requireFoundation(typeof input.machine_id==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(input.machine_id),'foundation_machine_invalid',400);}
export async function loadFoundationTask(db,taskId,input){
 requireFoundation(UUID.test(taskId??'')&&UUID.test(input.run_id??''),'foundation_identity_invalid',400);
 const task=(await db.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[taskId])).rows[0],job=task?.result?.foundation_runner;
 requireFoundation(task?.task_type==='workflow_dispatch'&&task.payload?.commander_protocol===FOUNDATION_PROTOCOL&&job?.task_id===taskId&&job.run_id===input.run_id&&job.machine_id===input.machine_id,'foundation_task_owner_conflict');
 return {task,job};
}
async function resolveClaimTarget(db,row,input){
  const original=row.payload.workflow_definition;
  const fixed=await resolveFoundationRelease(db,{workflow_id:original?.workflow_id,release_id:original?.release_id});
  requireFoundation(fixed.machine_id===input.machine_id&&fixed.definition.workflow_definition_version_id===original.workflow_definition_version_id&&fixed.definition.snapshot_sha256===original.snapshot_sha256&&digest(fixed.runtime)===digest(row.payload.foundation_request.runtime),'foundation_definition_changed');
  requireFoundation(row.payload.workflow_key===fixed.row.key,'foundation_definition_changed');
  validateFoundationInput(fixed.runtime,row.payload.workflow_input);
  let assignment;
  if(row.payload.managed_binding_key!==undefined){
   requireFoundation(row.payload.source===NOTION_FOUNDATION_SOURCE && UUID.test(row.payload.notion_page_id)
    && row.tenant_id && row.tenant_id===row.payload.tenant_id
    && row.payload.managed_binding_key===row.payload.workflow_input.binding_key,'foundation_managed_binding_conflict');
   assignment={key:row.payload.managed_binding_key,tenant_id:row.tenant_id};
  }
  return {fixed,assignment};
}
export async function claimFoundationTask(pool,input,services={}){
 validateMachineRequest(input,['machine_id','task_id','auth_routing']);
 requireFoundation(input.auth_routing===undefined||input.auth_routing===true,'foundation_input_invalid',400);
 if(input.task_id!==undefined)requireFoundation(UUID.test(input.task_id),'foundation_identity_invalid',400);
 return foundationTransaction(pool,'foundation-claim:'+input.machine_id,async db=>{
  const eligible=await eligibleCoordinationTasks(db,input.machine_id);
  const row=(await db.query(`SELECT * FROM tasks WHERE task_type='workflow_dispatch' AND payload->>'commander_protocol'=$1
   AND COALESCE(payload->>'source','') NOT IN (${standaloneWorkerSourceList})
   AND payload->'foundation_request'->>'machine_id'=$2 AND status IN ('queued','in_progress')
   AND (result#>>'{foundation_agent_process,run_id}' IS NULL
     OR result#>>'{foundation_agent_process,run_id}' IS DISTINCT FROM result#>>'{foundation_runner,run_id}')
   AND ($4::boolean OR NOT payload ? 'resolved_auth_mode')
   AND (payload->>'source' IS DISTINCT FROM 'foundation_coordination' OR id=ANY($5::uuid[]))
   AND ($3::uuid IS NULL OR id=$3::uuid) ORDER BY (status='in_progress') DESC,created_at,id FOR UPDATE SKIP LOCKED LIMIT 1`,[FOUNDATION_PROTOCOL,input.machine_id,input.task_id??null,input.auth_routing===true,eligible])).rows[0];
  if(!row)return {job:null};
  if(row.payload?.source==='foundation_coordination'){
   const locked=await db.query(`SELECT 1 FROM tenant_coordination WHERE task_id=$1 AND tenant_id=$2
     AND NOT paused AND due_at>clock_timestamp() FOR SHARE`,[row.id,row.tenant_id]);
   if(!locked.rowCount)return {job:null};
  }
  if(row.result?.foundation_runner){
   const job=row.result.foundation_runner;requireFoundation(job.resolved_auth_mode===row.payload.resolved_auth_mode&&row.status==='in_progress'&&row.claimed_by==='foundation:'+input.machine_id&&job.task_id===row.id&&job.machine_id===input.machine_id,'foundation_task_owner_conflict');return {job};
  }
  requireFoundation(row.status==='queued'&&!row.claimed_by,'foundation_task_owner_conflict');
  const {fixed,assignment}=await resolveClaimTarget(db,row,input);
  const runId=randomUUID(),now=(services.now??Date.now)();
  const definition={...fixed.definition,attempt_key:`${row.id}:1`,actor:'commander-foundation'};
  const job={task_id:row.id,run_id:runId,machine_id:input.machine_id,...(row.tenant_id?{tenant_id:row.tenant_id}:{}),...(assignment?{managed_binding:assignment}:{}),runtime:fixed.runtime,definition,release:fixed.release,input:{...row.payload.workflow_input,run_tag:runId},deadline_ms:now+fixed.runtime.timeout_ms,...(fixed.runtime.cleanup_timeout_ms?{cleanup_deadline_ms:now+fixed.runtime.timeout_ms+fixed.runtime.cleanup_timeout_ms}:{})};
  const routing={};
  if(row.payload.source===NOTION_FOUNDATION_SOURCE){
   const page=row.payload.notion_page_id;
   routing.foundation_notion=row.tenant_id&&row.tenant_id===row.payload.tenant_id&&UUID.test(page)
    &&row.payload.foundation_request?.source_id==='foundation:notion:'+page
    ?{task_id:row.id,tenant_id:row.tenant_id,notion_page_id:page}:null;
  }
  if(row.payload.resolved_auth_mode!==undefined){
   const {execution_mode,resolved_auth_mode}=row.payload;
   requireFoundation(row.payload.source===NOTION_FOUNDATION_SOURCE&&row.payload.requires_native_agent
    &&resolveFoundationAuth(execution_mode,fixed.release.environment)===resolved_auth_mode,'foundation_auth_mode_conflict');
   job.resolved_auth_mode=resolved_auth_mode;
   Object.assign(routing,{execution_mode,resolved_auth_mode});
  }
  if(row.payload.requires_native_agent)await attachRunInsights(db,job);
  const registered=await (services.startRun??startRun)({taskId:row.id,runId,source:'commander-foundation',definition,context:{workflow_key:row.payload.workflow_key,...routing}},{pool,transactionClient:db});
  requireFoundation(registered?.binding?.run_id===runId,'foundation_run_registration_failed');
  await db.query("UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('foundation_runner',$2::jsonb),status='in_progress',claimed_by=$3,claimed_at=NOW(),executor_kind='script',started_at=COALESCE(started_at,NOW()),updated_at=NOW() WHERE id=$1",[row.id,JSON.stringify(job),'foundation:'+input.machine_id]);
  return {job};
 });
}
export async function recoverPausedFoundationTasks(db, responseLevel) {
  if (responseLevel !== 'auto_recovery') return 0;

  const result = await db.query(`
    WITH eligible AS (
      SELECT id FROM tasks
      WHERE task_type = 'workflow_dispatch'
        AND payload->>'commander_protocol' = $1
        AND status = 'paused'
        AND error_message = 'escalation_graceful_degrade'
        AND status_history->-1->>'source' = 'escalation_graceful_degrade'
        AND status_history->-1->>'to' = 'paused'
        AND claimed_by IS NULL AND claimed_at IS NULL AND started_at IS NULL
        AND NOT COALESCE(result ? 'foundation_runner', false)
      ORDER BY updated_at, id
      LIMIT 5 FOR UPDATE SKIP LOCKED
    )
    UPDATE tasks
    SET status = 'queued',
        error_message = NULL,
        updated_at = NOW(),
        status_history = status_history || jsonb_build_array(jsonb_build_object(
          'from', 'paused', 'to', 'queued', 'changed_at', NOW(),
          'source', 'foundation_preclaim_recovery'
        ))
    FROM eligible
    WHERE tasks.id = eligible.id
  `, [FOUNDATION_PROTOCOL]);
  return result.rowCount ?? 0;
}

export async function prepareFoundationTask(pool,taskId,input){
 validateMachineRequest(input,['machine_id','run_id','profile_document','runtime_revision','definition_sha256','resolved_auth_mode']);
 return foundationTransaction(pool,'foundation-task:'+taskId,async db=>{
  const {task,job}=await loadFoundationTask(db,taskId,input);
  requireFoundation(task.status==='in_progress','foundation_task_not_running');
  const release=await getRelease(db,job.definition.release_id),workflow=release.payload.workflows.find(w=>w.id===job.definition.workflow_definition_version_id&&w.workflow_id===job.definition.workflow_id);
  requireFoundation(workflow&&workflow.payload_sha256===job.definition.snapshot_sha256,'foundation_definition_changed');
  const doc=parseFoundationProfile(input.profile_document,job.runtime,release,workflow);
  if(task.payload.requires_native_agent)requireFoundation((doc.profile.workflow_agent!==undefined||doc.profile.skill_runtime?.workflow_skill!==undefined)
   && doc.profile.adapter===undefined,'foundation_native_agent_required');
  requireFoundation(job.resolved_auth_mode===task.payload.resolved_auth_mode
   &&input.resolved_auth_mode===job.resolved_auth_mode
   &&!(doc.profile.commander?.provider==='openai_agents'&&job.resolved_auth_mode==='subscription'),
   'foundation_auth_mode_conflict');
  const run=preparedFoundationRun(job,doc.contract,input.runtime_revision,doc.playbook);
  requireFoundation(run.definition_sha256===input.definition_sha256,'foundation_manifest_identity_conflict');
  if(job.run){requireFoundation(digest(job.run)===digest(run),'foundation_manifest_identity_conflict');return {run:job.run};}
  requireFoundation(Date.now()<job.deadline_ms,'foundation_deadline_exceeded');
  const agent=doc.profile.workflow_agent,verifier=agent?.result_verifier;
  const skillOnly=agent!==undefined&&doc.profile.adapter===undefined&&verifier===undefined
   &&agent.resource_provider===undefined&&allAgentActivities(run.contract);
  const next={...job,run,profile_sha256:job.runtime.profile_ref.digest,
   ...(verifier===undefined?{}:{result_verifier_sha256:doc.profile.files[verifier]}),
   ...(agent===undefined?{}:{execution_mode:'native-parent'}),
   ...(skillOnly?{completion_mode:SKILL_DELIVERIES_MODE}:{})};
  await db.query("UPDATE tasks SET result=jsonb_set(result,'{foundation_runner}',$2::jsonb),updated_at=NOW() WHERE id=$1",[taskId,JSON.stringify(next)]);
  return {run};
 });
}

// 只恢复操作员指定的那一次系统暂停，保留原单和全部冻结输入。
export async function resumePreclaimTask(pool,taskId,input){
 validateMachineRequest(input,['machine_id','paused_at']);
 requireFoundation(UUID.test(taskId??'')&&typeof input.paused_at==='string'&&Number.isFinite(Date.parse(input.paused_at)),
  'foundation_pause_identity_invalid',400);
 return foundationTransaction(pool,'foundation-task:'+taskId,async db=>{
  const row=(await db.query(`SELECT * FROM tasks WHERE id=$1 AND task_type='workflow_dispatch'
   AND payload->>'commander_protocol'=$2
   AND COALESCE(payload->>'source','') NOT IN (${standaloneWorkerSourceList})
   AND payload#>>'{foundation_request,machine_id}'=$3
   AND status='paused' AND error_message='escalation_emergency_brake'
   AND jsonb_typeof(status_history)='array'
   AND status_history->-1->>'source'=error_message
   AND status_history->-1->>'from'='queued' AND status_history->-1->>'to'='paused'
   AND status_history->-1->>'changed_at'=$4
   AND claimed_by IS NULL AND claimed_at IS NULL AND started_at IS NULL
   AND NOT COALESCE(result ?| ARRAY['foundation_runner','foundation_agent_process'],false)
   FOR UPDATE`,[taskId,FOUNDATION_PROTOCOL,input.machine_id,input.paused_at])).rows[0];
  requireFoundation(row,'foundation_pause_conflict');
  const runs=await db.query('SELECT 1 FROM task_runs WHERE task_id=$1 LIMIT 1',[taskId]);
  requireFoundation(!runs.rowCount,'foundation_task_already_run');
  await resolveClaimTarget(db,row,input);
  requireFoundation(getCurrentResponseLevel()==='auto_recovery','foundation_recovery_not_ready');
  await db.query(`UPDATE tasks SET status='queued',error_message=NULL,updated_at=NOW(),
    status_history=status_history||jsonb_build_array(jsonb_build_object(
     'from','paused','to','queued','changed_at',NOW(),'source','foundation_operator_preclaim_recovery',
     'machine_id',$2::text,'paused_at',$3::text))
    WHERE id=$1`,[taskId,input.machine_id,input.paused_at]);
  return {task_id:taskId,status:'queued'};
 });
}
