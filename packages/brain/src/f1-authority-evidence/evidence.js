import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

export const F1_LAYERS=Object.freeze(['scripted','unexpected_observation','exploration']);
export const F1_SUPPORT_PATHS=Object.freeze(['packages/brain/scripts/f1-authority/runtime.mjs','packages/brain/scripts/f1-authority/sandbox.mjs']);
const HASH=/^[a-f0-9]{64}$/,SHA=/^[a-f0-9]{40}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash=value=>createHash('sha256').update(value).digest('hex');
const text=value=>typeof value==='string'&&value.trim().length>0;
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
export function validF1Authority(authority){
 return authority?.schema_version==='f1-authority/v1'&&matches(HASH,authority.digest)
  &&matches(SHA,authority.revision)&&matches(HASH,authority.source_set_sha256)&&matches(HASH,authority.contract_sha256)
  &&['activity_id','workflow_id','capability_id','activity_version_id','workflow_version_id'].every(key=>matches(UUID,authority[key]))
  &&Array.isArray(authority.layers)&&authority.layers.length===3
  &&authority.layers.every((item,index)=>item.layer===F1_LAYERS[index]&&text(item.case_id)&&text(item.criterion)
   &&typeof item.driver_path==='string'&&/^[A-Za-z0-9_./-]+$/.test(item.driver_path)
   &&!item.driver_path.startsWith('/')&&!item.driver_path.split('/').some(part=>!part||part==='.'||part==='..')&&matches(HASH,item.content_sha256))
  &&new Set(authority.layers.map(item=>item.case_id)).size===3&&new Set(authority.layers.map(item=>item.criterion)).size===3
  &&(authority.support_files===undefined||Array.isArray(authority.support_files)&&authority.support_files.length===2
   &&authority.support_files.every((item,index)=>item?.path===F1_SUPPORT_PATHS[index]&&matches(HASH,item.content_sha256)));
}

export function parseF1DriverReport(stdout,layer,input,exitCode){
 let report;
 try{if(!Buffer.isBuffer(stdout)||!stdout.length||stdout.length>1024*1024)throw Error();report=JSON.parse(stdout.toString('utf8'));}catch{throw Error('poteto_qa_f1_driver_report_invalid');}
 if(report?.schema_version!=='f1-driver-result/v1'||report.layer!==layer.layer||report.scope!=='isolated-backend-http-pg'
  ||report.input_sha256!==input.stdin_sha256||report.status!==(exitCode===0?'PASS':'FAIL')
  ||!Array.isArray(report.trace)||!report.trace.length||report.trace.length>1000
  ||report.trace.some(item=>!item||!text(item.action)||!Object.hasOwn(item,'observed')||item.observed===null)){
  throw Error('poteto_qa_f1_driver_report_invalid');
 }
 return report;
}

export function f1LayerObservation(authority,layer,input,exitCode,stdout,stderr){
 if(!validF1Authority(authority)||!authority.layers.includes(layer))throw Error('poteto_qa_f1_authority_invalid');
 return {authority_digest:authority.digest,layer:layer.layer,case_id:layer.case_id,criterion:layer.criterion,
  driver_path:layer.driver_path,content_sha256:layer.content_sha256,revision:input.revision,
  input_sha256:input.stdin_sha256,qa_run_id:input.qa_run_id,exit_code:exitCode,
  artifact_sha256:hash(JSON.stringify({exit_code:exitCode,stdout_sha256:hash(stdout),stderr_sha256:hash(stderr)}))};
}

export function readF1LayerObservations(authority,identity,observations,requirePassed=true){
 if(!validF1Authority(authority))throw Error('poteto_qa_f1_authority_invalid');
 const layers=authority.layers.map(expected=>{
  const found=observations.filter(item=>item.criterion===expected.criterion);
  if(found.length!==1)throw Error('poteto_qa_f1_observation_missing');
  const item=found[0];let recorded;
  try{recorded=JSON.parse(item.bytes.toString('utf8')).f1_layer;}catch{}
  const meta=item.f1_layer;
  if(!Buffer.isBuffer(item.bytes)||!item.bytes.length||!meta||!isDeepStrictEqual(recorded,meta)
   ||meta.authority_digest!==authority.digest||meta.revision!==identity.head||meta.input_sha256!==identity.input_sha256
   ||meta.qa_run_id!==identity.qa_run_id||typeof item.passed!=='boolean'||!Number.isSafeInteger(meta.exit_code)
   ||meta.exit_code<0||meta.exit_code>255||item.passed!==(meta.exit_code===0)||(requirePassed&&!item.passed)
   ||!['layer','case_id','criterion','driver_path','content_sha256'].every(key=>meta[key]===expected[key])
   ||!matches(HASH,meta.artifact_sha256))throw Error('poteto_qa_f1_observation_invalid');
  return {...expected,revision:meta.revision,exit_code:meta.exit_code,artifact_sha256:meta.artifact_sha256,observation_sha256:hash(item.bytes)};
 });
 return layers;
}

export function buildF1Evidence(authority,identity,observations){
 const layers=readF1LayerObservations(authority,identity,observations);
 return {schema_version:'f1-qa-evidence/v1',authority_digest:authority.digest,authority_revision:authority.revision,
  activity_version_id:authority.activity_version_id,workflow_version_id:authority.workflow_version_id,
  source_set_sha256:authority.source_set_sha256,contract_sha256:authority.contract_sha256,
  head:identity.head,input_sha256:identity.input_sha256,qa_run_id:identity.qa_run_id,layers};
}

export function validateF1Evidence(proof,authority,identity){
 const evidence=proof?.f1_authority;
 if(!validF1Authority(authority)||evidence?.schema_version!=='f1-qa-evidence/v1'
  ||evidence.authority_digest!==authority.digest||evidence.authority_revision!==authority.revision
  ||evidence.activity_version_id!==authority.activity_version_id||evidence.workflow_version_id!==authority.workflow_version_id
  ||evidence.source_set_sha256!==authority.source_set_sha256||evidence.contract_sha256!==authority.contract_sha256
  ||evidence.head!==identity.head||evidence.qa_run_id!==proof.qa_run_id||!matches(HASH,evidence.input_sha256)
  ||!Array.isArray(proof.evidence)||proof.evidence.some(item=>item.pending===undefined?item.input_sha256!==evidence.input_sha256:authority.layers.some(layer=>layer.criterion===item.criterion))
  ||!Array.isArray(evidence.layers)||evidence.layers.length!==3)return false;
 return authority.layers.every((expected,index)=>{
  const item=evidence.layers[index];
  return item&&['layer','case_id','criterion','driver_path','content_sha256'].every(key=>item[key]===expected[key])
   &&item.revision===identity.head&&item.exit_code===0&&matches(HASH,item.artifact_sha256)&&matches(HASH,item.observation_sha256);
 });
}
