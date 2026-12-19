import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import {validF1Authority} from '../../scripts/fleet-worker/poteto-qa-probe.mjs';
export {F1_LAYERS, F1_SUPPORT_PATHS, validF1Authority, parseF1DriverReport, f1LayerObservation}
  from '../../scripts/fleet-worker/poteto-qa-probe.mjs';

const HASH=/^[a-f0-9]{64}$/;
const hash=value=>createHash('sha256').update(value).digest('hex');
const matches=(pattern,value)=>typeof value==='string'&&pattern.test(value);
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
