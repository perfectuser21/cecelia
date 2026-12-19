import {createHash,generateKeyPairSync,randomUUID} from 'node:crypto';
import {describe,it,expect,vi} from 'vitest';
import {issuePotetoQa,potetoQaObservationDigest} from '../../scripts/fleet-worker/poteto-qa-issuer.mjs';
import {readIndependentE2E} from '../lib/poteto-independent-e2e.js';
import {codingStageReceipt} from '../routes/__tests__/helpers/coding-pathway-receipt.js';
import {f1LayerObservation} from './evidence.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
function setup(){
 const {privateKey,publicKey}=generateKeyPairSync('ed25519'),id=randomUUID(),result=codingStageReceipt(id);
 const candidate=result.ship_candidate,pin={task_id:id,repo:candidate.repo,pr:candidate.pr_number,base:'d'.repeat(40),head:candidate.head_sha};
 const authority={schema_version:'f1-authority/v1',digest:'9'.repeat(64),activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',activity_version_id:randomUUID(),workflow_version_id:randomUUID(),revision:'e'.repeat(40),source_set_sha256:'b'.repeat(64),contract_sha256:'c'.repeat(64),layers:['scripted','unexpected_observation','exploration'].map((layer,i)=>({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path:`packages/brain/scripts/f1-authority/${layer}.mjs`,content_sha256:String(i+1).repeat(64)}))};
 pin.authority_digest=authority.digest;
 const task={id,status:'in_progress',task_type:'dev',payload:{mode:'headed'},result};
 const input={pin,qaActor:'fixture:independent-qa',stdin:'same protected fixture input',afterMerge:result.coding_pathway_selection.acceptance.slice(1)};
 const host={signingKey:privateKey,readPullRequest:vi.fn(async()=>({...pin,state:'OPEN',merged:false})),readTask:vi.fn(async()=>structuredClone(task)),readAuthority:vi.fn(async()=>structuredClone(authority)),writeProof:vi.fn(async({independent_e2e})=>{task.result.independent_e2e=independent_e2e;return true;})};
 const run=request=>{
  const isHead=request.revision===pin.head,stdin_sha256=sha(request.stdin);
  const observations=request.criteria.map(({criterion})=>{
   const layer=authority.layers.find(item=>item.criterion===criterion),exit=isHead?0:1;
   const f1_layer=layer?f1LayerObservation(authority,layer,{...request,stdin_sha256},exit,Buffer.from('local controlled output'),Buffer.alloc(0)):null;
   return {criterion,case_id:null,case_pin:{kind:"sha256",value:"b".repeat(64)},passed:isHead,observation:`fixture exit=${exit}`,bytes:Buffer.from(JSON.stringify({exit_code:exit,...(f1_layer?{f1_layer}:{})})),...(f1_layer?{f1_layer}:{})};
  });
  const execution={provider:'codex',code:0,repo:request.repo,revision:request.revision,actor:input.qaActor,qa_run_id:request.qa_run_id,stdin_sha256,observations};
  const verdict={verdict:isHead?'PASS':'FAIL',evidence_sha256:potetoQaObservationDigest(execution)};
  execution.stdout=[{type:'thread.started',thread_id:randomUUID()},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(verdict)}},{type:'turn.completed'}].map(JSON.stringify).join('\n');
  return execution;
 };
 host.runRevision=vi.fn(async request=>run(request));
 return {input,host,task,pin,authority,publicKey,run,issue:()=>issuePotetoQa(input,host)};
}

describe('F1 protected issuer typed chain',()=>{
 it('signs full typed observations from protected execution and keeps generic pending DoD',async()=>{
  const f=setup(),envelope=await f.issue(),proof=JSON.parse(Buffer.from(envelope.body,'base64url'));
  expect(proof.f1_authority.layers.map(item=>item.layer)).toEqual(['scripted','unexpected_observation','exploration']);
  expect(f.host.runRevision.mock.calls[0][0].criteria.map(x=>x.criterion)).toEqual([f.task.result.coding_pathway_selection.acceptance[0],...f.authority.layers.map(item=>item.criterion)]);
  expect(readIndependentE2E(f.task,f.pin,f.publicKey,f.input.afterMerge,f.authority)?.verdict).toBe('PASS');
  expect(proof.evidence).toHaveLength(3);
  expect(f.host.readAuthority).toHaveBeenCalledTimes(2);
 });
 it.each([
  ['missing typed metadata',r=>delete r.observations[1].f1_layer],
  ['metadata differs from observed bytes',r=>r.observations[1].f1_layer.case_id='different-case'],
 ])('does not sign %s even if the native byte digest is unchanged',async(_label,change)=>{
  const f=setup();f.host.runRevision.mockImplementationOnce(async request=>f.run(request)).mockImplementationOnce(async request=>{const r=f.run(request);change(r);return r;});
  await expect(f.issue()).rejects.toThrow('poteto_qa_f1_observation_invalid');expect(f.host.writeProof).not.toHaveBeenCalled();
 });
 it('rechecks the authority after execution and refuses a version change',async()=>{
  const f=setup();f.host.readAuthority.mockResolvedValueOnce(f.authority).mockResolvedValueOnce({...f.authority,digest:'0'.repeat(64)});
  await expect(f.issue()).rejects.toThrow('poteto_qa_f1_authority_changed');expect(f.host.writeProof).not.toHaveBeenCalled();
 });
 it('cannot defer a required F1 layer',async()=>{
  const f=setup();f.input.afterMerge.push(f.authority.layers[0].criterion);
  await expect(f.issue()).rejects.toThrow();expect(f.host.runRevision).not.toHaveBeenCalled();
 });
 it.each(['missing','old'])('refuses a %s authority launch pin before running or signing',async kind=>{
  const f=setup();if(kind==='missing')delete f.input.pin.authority_digest;else f.input.pin.authority_digest='1'.repeat(64);
  await expect(f.issue()).rejects.toThrow('poteto_qa_f1_authority_pin_mismatch');
  expect(f.host.runRevision).not.toHaveBeenCalled();expect(f.host.writeProof).not.toHaveBeenCalled();
 });
});
