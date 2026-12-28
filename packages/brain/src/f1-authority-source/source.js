import {stepSha256} from '../../scripts/sync-steps-from-workspace.mjs';
import {appendConsumerEvidence,withConsumerEvidenceTransaction} from '../lib/consumer-evidence-store.js';
import {consumerSourceAdmissionScope,hasFrozenConsumerSource,sealedConsumerVersion} from '../lib/consumer-source-set.js';
import {prepareF1Source,servingF1PolicyMatches} from './git-source.js';
import {F1_IDENTITY,F1_SOURCE_PATH,F1_RUNTIME_PATHS,F1_POLICY_PATHS,F1_SUPPORT_PATHS,F1_LAYERS,F1_PROMISE,SHA,HASH,validateF1Definition,sourceFailure} from './policy.js';

export {F1_IDENTITY,F1_SOURCE_PATH,F1_RUNTIME_PATHS,F1_POLICY_PATHS,F1_SUPPORT_PATHS,F1_LAYERS,F1_PROMISE};
const I=F1_IDENTITY;
const unavailable=()=>sourceFailure('F1_AUTHORITY_UNAVAILABLE',409);
const digest=value=>stepSha256(JSON.parse(JSON.stringify(value)));
const arraySql=expression=>`CASE WHEN jsonb_typeof(${expression})='array' THEN ${expression} ELSE '[]'::jsonb END`;
const boundRouteSql=`f1_route.task_id=tasks.id AND f1_route.id::text=tasks.payload->>'routing_receipt_id'
  AND f1_route.canonical_task_type=tasks.task_type
  AND jsonb_typeof(f1_route.map_scope)='array'
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${arraySql('f1_route.map_scope')}) AS scope(value) WHERE jsonb_typeof(scope.value)<>'string')
  AND NOT EXISTS (SELECT 1 FROM work_routing_receipts successor WHERE successor.supersedes_receipt_id=f1_route.id)`;
export const F1_TASK_ROUTE_VALID_SQL=`(
  (tasks.payload->>'routing_receipt_id' IS NULL AND NOT EXISTS (SELECT 1 FROM work_routing_receipts own_route WHERE own_route.task_id=tasks.id))
  OR EXISTS (SELECT 1 FROM work_routing_receipts f1_route WHERE ${boundRouteSql})
)`;
export const F1_TASK_REQUIRED_SQL=`(EXISTS (
  SELECT 1 FROM harness_impact_contracts AS f1_impact
  WHERE f1_impact.task_id=tasks.id AND f1_impact.status='active' AND (
    EXISTS (SELECT 1 FROM jsonb_array_elements(${arraySql("f1_impact.contract_body->'affected_capabilities'")}) AS cap(value)
      WHERE cap.value->>'capability_id' IN ('F1','${I.capability_id}') OR cap.value#>>'{}' IN ('F1','${I.capability_id}'))
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(${arraySql("f1_impact.contract_body->'required_assertions'")}) AS assertion(value)
      WHERE assertion.value->>'journey_step_link_id'='${I.cell_id}'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(${arraySql("assertion.value->'source_bindings'")}) AS binding(value)
          WHERE binding.value->>'journey_step_link_id'='${I.cell_id}'))
  )) OR EXISTS (SELECT 1 FROM work_routing_receipts f1_route WHERE ${boundRouteSql}
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(${arraySql('f1_route.map_scope')}) AS scope(value)
      WHERE scope.value#>>'{}' IN ('F1','${I.capability_id}'))))`;
export async function readF1Registry(db,{lock=false}={}) {
  const suffix=lock?' FOR UPDATE':'';
  const workflow=(await db.query(`SELECT id,key,capability_id,status FROM workflows WHERE id=$1${suffix}`,[I.workflow_id])).rows[0];
  const activity=(await db.query(`SELECT id,promise FROM activities WHERE id=$1${suffix}`,[I.activity_id])).rows[0];
  const references=(await db.query(`SELECT id,workflow_id,activity_id,slot_key,sequence_no,active FROM workflow_activity_refs WHERE workflow_id=$1 AND activity_id=$2 AND active ORDER BY id${suffix}`,[I.workflow_id,I.activity_id])).rows;
  const cell=(await db.query(`SELECT id,step_id,journey_id,assertion_ref,assertion_revision FROM activity_cells WHERE id=$1${suffix}`,[I.cell_id])).rows[0];
  if(!workflow||workflow.capability_id!==I.capability_id||workflow.status==='retired'||!activity||activity.promise!==F1_PROMISE
    ||references.length!==1||!cell||cell.step_id!==I.activity_id||cell.journey_id!==I.capability_id
    ||!cell.assertion_ref||!Number.isSafeInteger(Number(cell.assertion_revision))||Number(cell.assertion_revision)<1)throw sourceFailure('F1_REGISTRY_IDENTITY_INVALID',409);
  const body={workflow,activity,reference:references[0],cell};
  return {...body,registry_sha256:digest(body)};
}

function validateInput(input) {
  if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['revision','expected_registry_sha256','actor','mode','main_run_id'].includes(k))
    ||!SHA.test(input.revision??'')||!HASH.test(input.expected_registry_sha256??'')
    ||typeof input.actor!=='string'||!input.actor.trim()||input.actor.length>200
    ||!['trusted_main','scratch_candidate'].includes(input.mode)
    ||input.mode==='trusted_main'&&(!Number.isSafeInteger(input.main_run_id)||input.main_run_id<1))throw sourceFailure('F1_SOURCE_INPUT_INVALID',400);
}

function authorityFromVersions(workflow,activity) {
  const contract=validateF1Definition((({executable:_executable,...rest})=>rest)(activity.payload.contract));
  const support_files=F1_SUPPORT_PATHS.map(path=>{
    const matches=activity.payload.implementation_bindings.filter(item=>item.path===path&&item.repo===I.repo&&item.revision===activity.source_commit);
    if(matches.length!==1||!HASH.test(matches[0].content_sha256??''))throw unavailable();
    return {path,content_sha256:matches[0].content_sha256};
  });
  const body={schema_version:'f1-authority/v1',workflow_id:I.workflow_id,activity_id:I.activity_id,capability_id:I.capability_id,
    activity_version_id:activity.id,workflow_version_id:workflow.id,revision:activity.source_commit,
    source_set_sha256:activity.payload.source_set_sha256,contract_sha256:activity.contract_sha256,layers:contract.layers,support_files};
  return {...body,digest:digest(body),admission_only:activity.payload.source_set_admission.source_basis==='scratch_candidate'};
}

export async function registerF1AuthoritySource(pool,input,options={}) {
  validateInput(input);
  const prepared=await prepareF1Source(pool,input,options);
  return withConsumerEvidenceTransaction(pool,'existing-factory-consumer-evidence',async db=>{
    const registry=await readF1Registry(db,{lock:true});
    if(registry.registry_sha256!==input.expected_registry_sha256)throw sourceFailure('F1_REGISTRY_CONFLICT',409);
    await prepared.checkMain();
    const source_set=[{repo:I.repo,revision:input.revision}];
    const implementation_bindings=prepared.bindings;
    const contract={...prepared.definition,executable:false};
    const common={schema_version:'f1-authority-source/v1',source_scope:'cecelia-factory',definition_scope:'consumer_evidence',
      registry_sha256:registry.registry_sha256,contract,implementation_bindings,source_set,
      source_set_sha256:digest({source_set,implementation_bindings}),
      source_set_admission:{status:'verified',source_basis:input.mode==='trusted_main'?'trusted_main_history':'scratch_candidate',purpose:input.mode==='trusted_main'?'consumer_source_only':'admission_only',...(input.mode==='trusted_main'?{run_id:input.main_run_id}:{})},
      verification:{runtime_status:'not_evaluated'}};
    const activity=await appendConsumerEvidence(db,'activity',I.activity_id,{...common,activity_id:I.activity_id,definition_key:'f1.three_layer_authority',steps:[]},prepared.source);
    const workflow=await appendConsumerEvidence(db,'workflow',I.workflow_id,{...common,workflow_id:I.workflow_id,key:registry.workflow.key,capability_id:I.capability_id,
      activities:[{reference_id:registry.reference.id,slot_key:registry.reference.slot_key,sequence_no:registry.reference.sequence_no,activity_id:I.activity_id,activity_version_id:activity.id}]},prepared.source);
    await prepared.checkMain();
    if((await readF1Registry(db)).registry_sha256!==registry.registry_sha256)throw sourceFailure('F1_REGISTRY_CONFLICT',409);
    return {actor:input.actor,registration_scope:'consumer_evidence',executable:false,registry_sha256:registry.registry_sha256,authority:authorityFromVersions(workflow,activity),versions:{workflow,activity}};
  });
}

export async function taskRequiresF1(db,task) {
  if(task?.canonical_f1_route_valid===false)throw unavailable();
  if(typeof task?.canonical_f1_required==='boolean')return task.canonical_f1_required;
  if(typeof task?.id!=='string')throw unavailable();
  const rows=(await db.query(`SELECT ${F1_TASK_REQUIRED_SQL} AS canonical_f1_required,${F1_TASK_ROUTE_VALID_SQL} AS canonical_f1_route_valid FROM tasks WHERE id=$1`,[task.id])).rows;
  if(rows.length!==1||rows[0].canonical_f1_route_valid!==true||typeof rows[0].canonical_f1_required!=='boolean')throw unavailable();
  return rows[0].canonical_f1_required;
}

function sealed(row,kind,admissionScope) {
  const source={repo:row.source_repo,path:row.source_path,commit:row.source_commit};
  if(row.source_repo!==I.repo||row.source_path!==F1_SOURCE_PATH||!SHA.test(row.source_commit??'')
    ||row.payload?.schema_version!=='f1-authority-source/v1'||row.payload?.contract?.executable!==false
    ||row.payload_sha256!==digest({source,payload:row.payload})||row.contract_sha256!==digest(row.payload.contract)
    ||row.payload?.[kind+'_id']!==I[kind+'_id']||!sealedConsumerVersion(row))return false;
  return row.payload.contract.layers.every(item=>hasFrozenConsumerSource(row.payload,I.repo,item.driver_path,admissionScope));
}

export async function readF1AuthorityForTask(db,task) {
  if(!await taskRequiresF1(db,task))return null;
  const registry=await readF1Registry(db).catch(()=>{throw unavailable();});
  const scope=await consumerSourceAdmissionScope(db);
  const rows=(await db.query(`SELECT wv.*,av.id AS activity_version_id,av.payload AS activity_payload,av.payload_sha256 AS activity_payload_sha256,
      av.contract_sha256 AS activity_contract_sha256,av.source_repo AS activity_source_repo,av.source_path AS activity_source_path,av.source_commit AS activity_source_commit
    FROM workflow_definition_versions wv
    CROSS JOIN LATERAL jsonb_array_elements(wv.payload->'activities') ref(value)
    JOIN activity_definition_versions av ON av.id=(ref.value->>'activity_version_id')::uuid AND av.activity_id=$2
    WHERE wv.workflow_id=$1 AND wv.payload->>'schema_version'='f1-authority-source/v1'
      AND wv.payload->>'registry_sha256'=$3
    ORDER BY wv.created_at DESC,wv.id DESC LIMIT 10`,[I.workflow_id,I.activity_id,registry.registry_sha256])).rows;
  for(const row of rows){
    const activity={id:row.activity_version_id,payload:row.activity_payload,payload_sha256:row.activity_payload_sha256,contract_sha256:row.activity_contract_sha256,source_repo:row.activity_source_repo,source_path:row.activity_source_path,source_commit:row.activity_source_commit};
    try{
      if(!sealed(row,'workflow',scope)||!sealed(activity,'activity',scope)||row.source_commit!==activity.source_commit
        ||row.contract_sha256!==activity.contract_sha256||activity.payload.registry_sha256!==registry.registry_sha256
        ||!await servingF1PolicyMatches(activity.payload.implementation_bindings,activity.source_commit,{signal:db.abortSignal}))continue;
      return authorityFromVersions(row,activity);
    }catch{ /* Invalid immutable history never grants authority. */ }
  }
  throw unavailable();
}
