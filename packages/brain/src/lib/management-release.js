import {isDeepStrictEqual as equal} from 'node:util';
import {resolveGitHubToken} from '../github-credentials.js';
import {definitionDigest,STAGES} from '../workflow-authoring/contracts.js';
import {createFixedGitReadSession} from '../workflow-authoring/fixed-git-source.js';
import {FREEZE_PROTOCOL,prepareDefinitionFreeze} from '../workflow-authoring/freeze.js';
import {CENTRAL_REPO} from './central-workflow-bundle.js';
import {readManagementChecks} from './central-workflow-artifact.js';

const MANAGEMENT_RELEASE='management_release_verification_v1';
const TARGET='us-mac-m4/management';
export function requiresManagementProof(input){
  return input.target===TARGET||input.ci_evidence.some(item=>item.report?.protocol===MANAGEMENT_RELEASE);
}
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
function check(ok,reason){
  if(!ok)throw Error(reason);
}

function checkVersion(row,source){
  check(row.source_repo===source.repo&&row.source_commit===source.commit&&row.source_path===source.path
    &&row.payload.registration_protocol===FREEZE_PROTOCOL&&!row.payload.definition_scope
    &&row.payload_sha256===definitionDigest({source,payload:row.payload})
    &&row.contract_sha256===definitionDigest(row.payload.contract),'冻结版本或指纹不一致');
}

async function verifyWorkflow(workflow,activities,revision,options){
  const {contract,activities:refs,key}=workflow.payload;
  const source={repo:CENTRAL_REPO,path:contract.source.ref,commit:revision};
  checkVersion(workflow,source);
  check(contract.source.repo===source.repo&&contract.source.revision===revision
    &&workflow.workflow_id===workflow.payload.workflow_id&&workflow.workflow_id===contract.workflow_id
    &&workflow.payload.capability_id===contract.capability_id&&contract.key===key
    &&contract.runtime?.transport==='codex-bridge'&&refs.length>0&&refs.length===contract.activities.length,
  '管理定义身份不匹配');
  for(const a of contract.activities){
    check(a.mutation_intent==='none'&&a.side_effects==='none'&&a.executor_kind==='agent'
      &&equal(a.validation,{kind:'independent'})&&a.implementation?.kind==='skill'
      &&!a.reuse_activity_id&&!(a.steps?.length||a.warehouse_dependencies?.length||Object.keys(a.resources??{}).length),
    '仅支持无资源的只读独立核验活动');
  }
  const proof=await prepareDefinitionFreeze(contract,options);
  for(const [i,ref] of refs.entries()){
    const slot=contract.activities[i],activity=activities.get(ref.activity_version_id);
    check(activity&&uuid(ref.reference_id)&&ref.sequence_no===i+1&&ref.slot_key===slot.key
      &&ref.activity_id===slot.activity_id&&ref.activity_id===activity.activity_id
      &&ref.activity_id===activity.payload.activity_id,'活动版本或引用不匹配');
    checkVersion(activity,source);
    const expected={...slot,workflow_authoring:{workflow_key:key,source:contract.source,runtime:contract.runtime}};
    check(equal(activity.payload.contract,expected)&&equal(activity.payload.steps,[])
      &&equal(activity.payload.resources,{})&&equal(activity.payload.implementation_bindings,proof.bindings.get(slot.key)),
    '冻结活动合同或固定实现不一致');
  }
}

/** 请求仅提供官方运行和原单的定位信息。实际 CI 和源码由服务端在事务外读取。 */
export async function prepareManagementRelease(input,definitions,{signal,deadline,fetchFn,resolveToken=resolveGitHubToken}){
  check(input.environment==='production'&&input.target===TARGET&&input.ci_evidence.length===1,'管理发布目标或核验数量错误');
  const {report,receipt,evidence_ref}=input.ci_evidence[0];
  const ids=report.authoring_task_ids,revision=report.source?.head_revision;
  const source={repo:CENTRAL_REPO,head_revision:revision};
  check(equal(report,{protocol:MANAGEMENT_RELEASE,source,authoring_task_ids:ids})&&equal(receipt,{run_id:receipt?.run_id})
    &&evidence_ref===`https://github.com/${CENTRAL_REPO}/actions/runs/${receipt.run_id}`
    &&Array.isArray(ids)&&ids.length===definitions.workflows.length&&ids.every(uuid)&&new Set(ids).size===ids.length
    &&input.components.every(c=>c.repo===CENTRAL_REPO&&c.revision===revision&&['repo','skill'].includes(c.kind)),
  '发布目标、原单或中央提交不匹配');
  const token=await resolveToken({signal});
  const ci=await readManagementChecks(revision,receipt.run_id,{token,signal,fetchFn});
  const options={signal,deadline,fetchFn,resolveToken:async()=>token,gitSession:createFixedGitReadSession({reuseBlobs:true})};
  const activities=new Map(definitions.activities.map(a=>[a.id,a]));
  for(const w of definitions.workflows)await verifyWorkflow(w,activities,revision,options);
  return {source,...ci};
}

async function completed(db,ids){
  check(ids.every(uuid)&&new Set(ids).size===ids.length,'任务身份缺失或重复');
  const {rows}=await db.query(`SELECT id,status,tenant_id,payload,jsonb_build_object(
    'workflow_authoring',(result->'workflow_authoring')-'catalog','workflow_validation',result->'workflow_validation') AS result
    FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`,[ids]);
  check(rows.length===ids.length&&rows.every(t=>t.status==='completed'
    &&(t.tenant_id??'default')==='default'&&(t.payload?.tenant_id??'default')==='default'),'原单或独验任务未完成');
  return rows;
}

/** 在发布事务内锁定原单和独验任务。核验人以登记时保存的独立验收记录为准。 */
export async function confirmManagementRelease(db,definitions,ids,ci){
  check(ci?.run_id&&ci.job_id,'缺少中央主线核验');
  const owners=await completed(db,ids);
  const checks=await completed(db,owners.map(t=>t.result?.workflow_authoring?.outputs?.verify?.validation_task_id));
  const registrations=definitions.workflows.map(w=>{
    const task=owners.find(t=>t.result.workflow_authoring.outputs.register?.current_definition_version_id===w.id);
    const state=task?.result.workflow_authoring;
    check(task?.payload.workflow_authoring===true&&task.payload.source==='workflow-authoring'
      &&state.stage==='completed'&&state.request.registration_protocol===FREEZE_PROTOCOL
      &&equal(state.receipts.map(r=>r.stage),STAGES)&&state.receipts.every(r=>equal(r.output,state.outputs[r.stage])),
    '原生登记记录不完整');
    const {compose,register,verify,build}=state.outputs,contract=w.payload.contract;
    check(register.readback_verified===true&&register.task_id===task.id&&register.registration_protocol===FREEZE_PROTOCOL
      &&register.status==='active'&&register.key===contract.key&&register.version===contract.version
      &&register.workflow_id===w.workflow_id&&equal(register.activity_ids,w.payload.activities.map(r=>r.activity_id))
      &&equal(compose.definition,contract)&&compose.definition_sha256===w.contract_sha256
      &&register.definition_sha256===w.contract_sha256,'原生登记与固定版本不匹配');
    const review=checks.find(t=>t.id===verify.validation_task_id),result=review?.result?.workflow_validation;
    check(review&&!ids.includes(review.id)&&!build.implementation_task_ids.includes(review.id)
      &&result?.verdict==='PASS'&&result.authoring_task_id===task.id&&equal(result,verify.validation)
      &&text(result.actor)&&result.actor!==state.request.actor&&result.definition_sha256===w.contract_sha256
      &&Array.isArray(result.evidence_refs)&&result.evidence_refs.length&&result.evidence_refs.every(text)
      &&Array.isArray(result.activity_keys)&&contract.activities.every(a=>result.activity_keys.includes(a.key)),
    '缺少同单独立验收或逐项证据');
    return {workflow_definition_version_id:w.id,authoring_task_id:task.id,validation_task_id:review.id,
      validation_sha256:definitionDigest(result)};
  });
  return {...ci,registrations};
}
