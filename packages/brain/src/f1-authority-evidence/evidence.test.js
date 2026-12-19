import {generateKeyPairSync,sign} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import {readIndependentE2E} from '../lib/poteto-independent-e2e.js';

export const authorityFixture=()=>({schema_version:'f1-authority/v1',digest:'9'.repeat(64),
 activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',
 activity_version_id:'235ca88b-7d28-4897-ac7d-0bb743f33167',workflow_version_id:'135ca88b-7d28-4897-ac7d-0bb743f33167',revision:'e'.repeat(40),source_set_sha256:'b'.repeat(64),contract_sha256:'c'.repeat(64),
 layers:['scripted','unexpected_observation','exploration'].map((layer,i)=>({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path:`packages/brain/scripts/f1-authority/${layer}.mjs`,content_sha256:String(i+1).repeat(64)}))});

function fixture(change=()=>{},expected=authorityFixture()){
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const identity={repo:'perfectuser21/cecelia',pr:41,base:'d'.repeat(40),head:'a'.repeat(40)};
 const acceptance=['generic criterion'];
 const proof={schema_version:'poteto-independent-e2e/v1',task_id:'aa1f01f5-b4de-4955-993b-407f95e4a8bf',...identity,development_run_id:null,development_actor:'developer',qa_run_id:'339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24',qa_actor:'independent:qa',playbook:'bug-fix',source_revision:'f'.repeat(40),verdict:'PASS',
  codex:{base:{thread_id:'375ca88b-7d28-4897-ac7d-0bb743f33167',events_sha256:'4'.repeat(64),verdict:'FAIL'},head:{thread_id:'0d3a4f59-2921-4ac3-a7ff-4657c542589f',events_sha256:'5'.repeat(64),verdict:'PASS'}},
  evidence:[{criterion:acceptance[0],input_sha256:'1'.repeat(64),base:{observation:'baseline',sha256:'2'.repeat(64)},head:{observation:'candidate',sha256:'3'.repeat(64)}}]};
 proof.f1_authority={schema_version:'f1-qa-evidence/v1',authority_digest:expected.digest,authority_revision:expected.revision,activity_version_id:expected.activity_version_id,workflow_version_id:expected.workflow_version_id,source_set_sha256:expected.source_set_sha256,contract_sha256:expected.contract_sha256,head:identity.head,input_sha256:'1'.repeat(64),qa_run_id:proof.qa_run_id,
  layers:expected.layers.map(item=>({...item,revision:identity.head,exit_code:0,artifact_sha256:'7'.repeat(64),observation_sha256:'8'.repeat(64)}))};
 change(proof);
 const bytes=Buffer.from(JSON.stringify(proof));
 const task={id:proof.task_id,payload:{mode:'headed'},result:{coding_pathway_selection:{playbook:proof.playbook,source_revision:proof.source_revision,acceptance,actor:'developer',intent:'核验固定来源的三层签名凭证'},ship_candidate:{actor:'developer'},independent_e2e:{body:bytes.toString('base64url'),signature:sign(null,bytes,privateKey).toString('base64url')}}};
 return readIndependentE2E(task,identity,publicKey,[],expected);
}

describe('F1 signed immutable authority coverage',()=>{
 it('accepts exact full three-layer signed evidence',()=>expect(fixture()).not.toBeNull());
 it.each([
  ['missing envelope',p=>delete p.f1_authority],
  ['missing layer',p=>p.f1_authority.layers.pop()],
  ['duplicate layer',p=>p.f1_authority.layers[2]=p.f1_authority.layers[0]],
  ['old authority',p=>p.f1_authority.authority_digest='0'.repeat(64)],
  ['old immutable version',p=>p.f1_authority.activity_version_id='035ca88b-7d28-4897-ac7d-0bb743f33167'],
  ['other case',p=>p.f1_authority.layers[0].case_id='f1.other'],
  ['changed driver',p=>p.f1_authority.layers[0].content_sha256='0'.repeat(64)],
  ['replayed head',p=>p.f1_authority.head='b'.repeat(40)],
  ['different input',p=>p.f1_authority.input_sha256='0'.repeat(64)],
  ['different qa run',p=>p.f1_authority.qa_run_id='139ec0ac-d503-4ba8-9ad7-bcb7dda1bb24'],
  ['failed execution',p=>p.f1_authority.layers[0].exit_code=1],
  ['wrong runtime revision',p=>p.f1_authority.layers[0].revision='b'.repeat(40)],
 ])('rejects %s even when signed by local fixture authority',(_label,change)=>expect(fixture(change)).toBeNull());
});
