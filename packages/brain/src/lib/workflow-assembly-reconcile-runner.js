import {randomUUID} from 'node:crypto';
import {collectTaskResourceRefs,checkResourcesHealth} from './resource-health.js';
import {ensureAssemblyGapTask} from './workflow-assembly-reconcile-tasks.js';
import {auditAssemblyDerivations,isAssemblyReconcileEnvironment} from './workflow-assembly-reconcile-derived.js';
import {definitionDigest} from '../workflow-authoring/contracts.js';
import {reconcileGapState} from './workflow-assembly-reconcile.js';
const CURSOR='workflow_assembly_reconcile_cursor:v1';
const supported=row=>row.payload?.workflow_authoring===true
  && row.result?.workflow_authoring?.request?.assembly_mode===true
  && row.result?.workflow_authoring?.request?.registration_protocol==='definition-freeze-v1'
  && row.result?.workflow_authoring?.request?.execution_protocol==='workflow-authoring-execution-v1';
const tenant=row=>row.tenant_id ?? row.payload?.tenant_id ?? 'default';
const deadlineError=()=>Object.assign(Error('assembly_reconcile_budget'),{code:'assembly_reconcile_budget'});

const READINESS_REASON_CODES = new Set([
  'candidate_environment_unsupported',
  'execution_protocol_required',
  'readiness_identity_mismatch',
  'compose_definition_missing',
  'candidate_owner_missing',
  'authoring_authority_revoked',
  'readiness_deadline_exceeded',
  'readiness_authorization_required',
  'readiness_unavailable',
  'resource_unavailable',
  'resource_unknown',
]);

function readinessReasonCodes(gaps, identityMismatch) {
  const codes = new Set();
  if (Array.isArray(gaps)) {
    for (const gap of gaps) {
      const code = gap?.code;
      codes.add(READINESS_REASON_CODES.has(code) ? code : 'readiness_rejection_unclassified');
      if (codes.size === 8) break;
    }
  }
  if (identityMismatch && codes.size === 0) codes.add('readiness_identity_mismatch');
  return [...codes];
}

async function defaultAdvance(pool,id,options){
  const service=await import('../workflow-authoring/assembly-driver.js');
  return service.advanceAuthoringAssembly(pool,id,options);
}

async function defaultReadiness(pool,id,options){
  const service=await import('../workflow-authoring/execution-proof.js');
  return service.readAuthoringReadiness(pool,id,options);
}

/** 专用连接持会话锁，直到真实handler结束；外层Promise.race超时不会解锁旧轮。 */
export async function runWorkflowAssemblyReconcile(pool,options={}){
  const now=options.now ?? Date.now,budget=Math.max(1,Math.min(20000,options.budgetMs ?? 20000));
  const deadline=now()+budget,check=()=>{if(options.signal?.aborted)throw Object.assign(Error('assembly_reconcile_cancelled'),{code:'assembly_reconcile_cancelled'});if(now()>=deadline)throw deadlineError();};
  if(options.signal?.aborted)return {stopped:'cancelled'};
  let connection;
  try{
    connection=await new Promise((resolve,reject)=>{
      let settled=false;const fail=()=>{if(!settled){settled=true;clearTimeout(timer);options.signal?.removeEventListener('abort',abort);reject(options.signal?.aborted?Object.assign(Error('assembly_reconcile_cancelled'),{code:'assembly_reconcile_cancelled'}):deadlineError());}};
      const abort=()=>fail(),timer=setTimeout(fail,Math.max(1,deadline-now()));
      options.signal?.addEventListener('abort',abort,{once:true});
      Promise.resolve().then(()=>pool.connect()).then(client=>{
        if(settled){client.release();return;}settled=true;clearTimeout(timer);options.signal?.removeEventListener('abort',abort);resolve(client);
      },error=>{if(!settled){settled=true;clearTimeout(timer);options.signal?.removeEventListener('abort',abort);reject(error);}});
    });
  }catch(error){
    if(error.code==='assembly_reconcile_cancelled' || error.code==='assembly_reconcile_budget')return {stopped:error.code==='assembly_reconcile_cancelled'?'cancelled':'budget'};
    throw error;
  }
  let locked=false,transaction=false,lockKey,destroy,roundError;
  // 原生statement_timeout覆盖事务前读取与锁等待，query_timeout防失联；不靠外层race宣称已停。
  const client={query:async(text,values)=>{
    check();let remaining=Math.max(1,deadline-now());
    await connection.query({text:"SELECT set_config('statement_timeout',$1,false)",values:[String(remaining)],query_timeout:remaining+250});
    check();remaining=Math.max(1,deadline-now());
    return connection.query({text,values,query_timeout:remaining+250});
  }};
  const rollback=()=>connection.query({text:'ROLLBACK',query_timeout:5000});
  const report={checked:0,skipped_objects:0,errors:0};
  const cursor=async id=>{
    check();await client.query(`INSERT INTO working_memory(key,value_json,updated_at) VALUES($1,$2,NOW())
      ON CONFLICT(key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=NOW()`,[CURSOR,{last_id:id}]);check();
  };
  try{
    check();const identity=(await client.query('SELECT current_database() AS database,current_schema() AS schema')).rows[0];check();
    lockKey=`workflow-assembly-reconcile:${identity.database}:${identity.schema}`;
    locked=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,6)) AS locked',[lockKey])).rows[0]?.locked===true;
    if(!locked)return {skipped:'locked'};
    // 仅服务端原生观测入口使用：持同一会话锁，先确保持久owner头；失败禁止任何业务写。
    if(options.onLocked && await options.onLocked(connection,{deadline,check})===false)return {skipped:'replayed'};
    const nativeRunId = options.nativeRunId;
    const observationRunId = typeof nativeRunId === 'string' && /^native:assembly:[a-f0-9]{64}$/.test(nativeRunId)
      ? nativeRunId : `reconcile:assembly:${randomUUID()}`;
    const executeRound=async()=>{
    check();const last=(await client.query('SELECT value_json FROM working_memory WHERE key=$1',[CURSOR])).rows[0]?.value_json?.last_id ?? null;
    const scan=async after=>(await client.query(`SELECT * FROM tasks WHERE payload->>'workflow_authoring'='true'
      AND result#>>'{workflow_authoring,request,assembly_mode}'='true'
      AND result#>>'{workflow_authoring,request,registration_protocol}'='definition-freeze-v1'
      AND result#>>'{workflow_authoring,request,execution_protocol}'='workflow-authoring-execution-v1'
      AND ($1::uuid IS NULL OR id>$1::uuid) ORDER BY id LIMIT $2`,[after,Math.max(1,Math.min(20,options.limit ?? 5))])).rows;
    check();let rows=await scan(last);check();
    if(!rows.length && last){rows=await scan(null);check();}
    check();if(!rows.length){await cursor(null);return report;}
    for(const row of rows){
      let phase='definition';
      try{
      check();if(!supported(row)){report.skipped_objects++;await cursor(row.id);continue;}
      const prior=row.result?.workflow_assembly_reconcile;
      const definition=row.result?.workflow_authoring?.outputs?.compose?.definition;
      if(!definition){report.skipped_objects++;await cursor(row.id);continue;}
      const digest=definitionDigest(definition),target=`candidate:${digest}`,tenantId=tenant(row);
      phase='readiness';
      if(prior?.target_version===target && prior.next_check_at>now()){report.skipped_objects++;await cursor(row.id);continue;}
      let readiness;
      const resourceRefs=[...new Map([...collectTaskResourceRefs(row.payload),...(prior?.target_version===target?prior.resource_refs??[]:[])].map(r=>[r.type+'\0'+r.key,r])).values()];
      let resourceCondition='ready';
      try{
        const health=await checkResourcesHealth(client,resourceRefs,{now:now()});check();
        if(health.blocked.length)resourceCondition='safe_stop';
        else if(health.degraded.length || health.stale.length || health.unknown.length)resourceCondition='unknown';
      }catch{check();resourceCondition='unknown';}
      let driverError=false,advanced;
      const tenantConflict=row.tenant_id!=null && row.payload?.tenant_id!=null && row.tenant_id!==row.payload.tenant_id;
      try{
        if(!tenantConflict && resourceCondition==='ready' && isAssemblyReconcileEnvironment(identity.database)
          && (options.advanceAuthoring || !options.readReadiness)){
          try{check();advanced=await (options.advanceAuthoring??defaultAdvance)(pool,row.id,{...options.authoringOptions,tenantId,deadline,signal:options.signal});check();}
          catch{check();driverError=true;}
        }
        readiness=tenantConflict?{}:resourceCondition!=='ready'
          ?{protocol:'workflow-authoring-execution-v1',tenant_id:tenantId,definition_sha256:digest,target_version:target,status:'blocked',resource_condition:resourceCondition,gaps:[{code:resourceCondition==='safe_stop'?'resource_unavailable':'resource_unknown'}]}
          :await (options.readReadiness ?? defaultReadiness)(pool,row.id,{...options.authoringOptions,tenantId,deadline,signal:options.signal});
        check();
      }catch(error){
        check();readiness={protocol:'workflow-authoring-execution-v1',tenant_id:tenantId,definition_sha256:digest,target_version:target,status:'blocked',resource_condition:'unknown',gaps:[{code:error.status===403 || error.status===401?'readiness_authorization_required':'readiness_unavailable'}]};
      }
      check();
      const identityMismatch = readiness.protocol!=='workflow-authoring-execution-v1' || readiness.tenant_id!==tenantId
        || readiness.definition_sha256!==digest || readiness.target_version!==target;
      // 先截取拒绝码，再按原规则替换不完整的 readiness 身份。
      const readinessReasons = readinessReasonCodes(readiness.gaps, identityMismatch);
      if(identityMismatch){
        readiness={protocol:'workflow-authoring-execution-v1',status:'blocked',resource_condition:'unknown',gaps:[{code:'readiness_identity_mismatch'}]};
      }
      if(driverError)readiness={...readiness,status:'blocked',gaps:[...readiness.gaps??[],{code:'driver_unavailable'}]};
      const pending=advanced?.status==='awaiting_execution' && resourceCondition==='ready' && readiness.resource_condition!=='safe_stop'
        && !readiness.gaps?.some(g=>/resource|authority_revoked|permission|isolation|environment/.test(g.code));
      const observation={...readiness,awaiting_execution:pending,tenant_id:tenantId,object_id:row.id,target_version:target,definition_sha256:digest};
      phase='write';
      try{
        check();await client.query('BEGIN');transaction=true;
        await client.query("SELECT set_config('statement_timeout',$1,true)",[String(Math.max(1,deadline-now()))]);check();
        const fresh=(await client.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[row.id])).rows[0];check();
        if(!fresh || !supported(fresh) || tenant(fresh)!==tenantId
          || definitionDigest(fresh.result?.workflow_authoring?.outputs?.compose?.definition)!==digest){
          await rollback();transaction=false;report.skipped_objects++;await cursor(row.id);continue;
        }
        const audit=!tenantConflict && fresh.result?.workflow_authoring_candidate
          ? await auditAssemblyDerivations(client,fresh,{transaction:'existing',check,repair:resourceCondition==='ready' && observation.resource_condition!=='safe_stop'}):{gaps:[],detected:[],repaired:[]};
        check();const before=fresh.result?.workflow_assembly_reconcile;
        const sameVersion=before?.target_version===target && before.definition_sha256===digest;
        const repairedAt=audit.repaired.length?new Date((await client.query('SELECT clock_timestamp() AS at')).rows[0].at).getTime():null;check();
        let previous=before;
        if(audit.detected.length){
          previous=reconcileGapState(previous,{...observation,status:'blocked',gaps:audit.detected},{now:now()});
          for(const issue of Object.values(previous.issues)){
            if(audit.repaired.some(g=>g.code===issue.gap.code && (g.activity_key??null)===issue.gap.activity_key))issue.repaired_at=repairedAt;
          }
        }
        const finalObservation={...observation,awaiting_execution:pending || audit.repaired.length>0 && resourceCondition==='ready' && observation.resource_condition!=='safe_stop',gaps:[...observation.gaps??[],...audit.gaps]};
        const state=reconcileGapState(previous,finalObservation,{now:now()});
        state.readiness_observation = {
          schema_version: 1,
          run_id: observationRunId,
          reason_codes: readinessReasons,
          identity_status: identityMismatch ? 'mismatch' : 'matched',
          checked_at: state.checked_at,
        };
        state.repair_sequence=sameVersion?before.repair_sequence??0:0;
        if(sameVersion && before.revalidation_request)state.revalidation_request=before.revalidation_request;
        if(audit.repaired.length){
          const input=fresh.result.workflow_authoring.request.validation_input;
          if(!input || typeof input!=='object' || Array.isArray(input))throw Error('validation_input_missing');
          state.repair_sequence++;
          const gapKeys=Object.values(state.issues).filter(i=>i.repaired_at===repairedAt).map(i=>i.key).sort();
          const gapId=definitionDigest(gapKeys),owner=fresh.result.workflow_authoring_candidate,inputSha=definitionDigest(input);
          const repairIdentity={protocol:'workflow-assembly-repair-v1',tenant_id:tenantId,authoring_task_id:row.id,
            definition_sha256:digest,input_sha256:inputSha,candidate_owner:owner,gap_id:gapId,sequence:state.repair_sequence};
          const attempt={protocol:'workflow-authoring-revalidation-v1',tenant_id:tenantId,authoring_task_id:row.id,
            definition_sha256:digest,input_sha256:inputSha,candidate_owner:owner,gap_id:gapId,repair_id:definitionDigest(repairIdentity)};
          state.revalidation_request={...attempt,attempt_id:definitionDigest(attempt),requested_at:new Date(repairedAt).toISOString()};
        }
        state.resource_refs=resourceRefs;
        state.derivations={checked_at:now(),detected:audit.detected,repaired:audit.repaired};
        if(fresh.result?.workflow_authoring_candidate && observation.resource_condition==='ready'
          && !audit.gaps.some(g=>g.code.startsWith('candidate_') || g.code==='execution_protocol_required')){
          for(const issue of Object.values(state.issues)){
            if(issue.status!=='open' || issue.target_version!==target || issue.definition_sha256!==digest)continue;
            check();const responsibility=await ensureAssemblyGapTask(client,fresh,issue,{check});check();
            if(responsibility){issue.repair_task_id=responsibility.task_id;issue.repair_task_status=responsibility.status;issue.routing_receipt_id=responsibility.routing_receipt_id;}
          }
        }
        check();await client.query("UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb,updated_at=NOW() WHERE id=$1",[row.id,{workflow_assembly_reconcile:state}]);
        check();await cursor(row.id);check();await client.query('COMMIT');transaction=false;report.checked++;
      }catch(error){
        if(transaction){await rollback();transaction=false;}
        throw error;
      }
      }catch(error){
        if(error.code==='assembly_reconcile_cancelled' || error.code==='assembly_reconcile_budget' || error.code==='57014' || error.message==='Query read timeout')throw error;
        report.errors++;check();
        // 结构坏单只留稳定错误码；不记录原异常文本/凭据，不影响同轮后续对象。
        const state={...(row.result?.workflow_assembly_reconcile ?? {}),protocol:'workflow-assembly-reconcile-v1',
          tenant_id:tenant(row),object_id:row.id,status:'blocked',checked_at:now(),
          structural_gaps:[{code:phase==='definition'?'definition_invalid':'reconcile_object_error'}]};
        try{check();await client.query("UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||$2::jsonb,updated_at=NOW() WHERE id=$1",[row.id,{workflow_assembly_reconcile:state}]);}
        catch(recordError){check();if(recordError.code==='57014')throw recordError;}
        check();await cursor(row.id);
      }
    }
    return report;
    };
    return options.runLocked ? await options.runLocked(executeRound,connection) : await executeRound();
  }catch(error){
    roundError=error;
    if(error.code==='assembly_reconcile_cancelled' || error.code==='assembly_reconcile_budget' || error.code==='57014' || error.message==='Query read timeout'){report.stopped=error.code==='assembly_reconcile_cancelled'?'cancelled':'budget';return report;}
    throw error;
  }finally{
    try{
      if(transaction)await rollback();
      await connection.query({text:'RESET statement_timeout',query_timeout:5000});
      if(locked && options.onSettled)await options.onSettled(connection,report,roundError);
      if(locked)await connection.query({text:'SELECT pg_advisory_unlock(hashtextextended($1,6))',values:[lockKey],query_timeout:5000});
    }catch(error){destroy=error;}finally{connection.release(destroy);}
  }
}
