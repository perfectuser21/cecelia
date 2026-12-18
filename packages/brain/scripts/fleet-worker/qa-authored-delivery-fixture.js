import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import author from './qa-author-contract.cjs';
import { createPotetoQaCaseRegistry } from './poteto-qa-cases.mjs';
import { createRegistrationReplay } from './poteto-qa-registrar-service.mjs';
import { replayReviewedCases } from './poteto-qa-registrar-replay.mjs';
import { registerReviewedCases } from './poteto-qa-registrar.mjs';

const work = [];
afterEach(()=>{for(const dir of work.splice(0)) fs.rmSync(dir,{recursive:true,force:true});});
const hash = text => createHash('sha256').update(text).digest('hex');
const native = (item,id=randomUUID())=>[{type:'thread.started',thread_id:id},{type:'turn.started'},
  {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(item)}},{type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n');

function fixture({ headed = false, workspace = false, noPending = false, firstCriterion } = {}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'protected-qa-author-'));
  work.push(root);
  const repo=headed ? (workspace ? 'perfectuser21/zenithjoy-workspace' : 'perfectuser21/cecelia') : 'perfectuser21/zenithjoy-skills';
  const id=randomUUID(), base='b'.repeat(40), development=headed ? null : randomUUID();
  const result=codingStageReceipt(id), candidate=result.ship_candidate;
  const criterion='配置文件 config.json 的 state 读取为 ready';
  const assertion={kind:'json_scalar',path:'config.json',pointer:['state'],equals:'ready'};
  candidate.repo=repo; candidate.pr_url=`https://github.com/${repo}/pull/${candidate.pr_number}`;
  const stage=result.coding_pathway_stage_verification;
  stage.pr_url=candidate.pr_url; stage.evidence[0].criterion=criterion;
  result.coding_pathway_selection.acceptance[0]=criterion;
  if (noPending) { result.coding_pathway_selection.acceptance.splice(1); stage.pending_criteria = []; }
  if (firstCriterion) {
    result.coding_pathway_selection.acceptance.unshift(firstCriterion);
    stage.evidence.unshift({...stage.evidence[0],criterion:firstCriterion});
  }
  const branch='cp-headed-delivery';
  const task={id,task_type:headed ? 'dev' : 'codex_dev',status:'in_progress',
    executor_kind:headed ? 'headed-session' : 'external-worker',claimed_by:candidate.actor,result,
    payload:headed
      ? {repo:workspace ? 'zenithjoy-workspace' : 'cecelia',work_kind:'coding_mutation',mode:'headed',headed_manual:'true',
        base_sha:'c'.repeat(40),branch,routing_receipt_id:randomUUID()}
      : {registered_coding:true,work_kind:'coding_mutation',base_repo:repo,repo:'zenithjoy-skills',
        base_sha:base,base_ref:'refs/heads/main',mode:'headless',current_run_id:development}};
  result.coding_pathway_qa_failure={code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,repo,pr:candidate.pr_number,
    base,head:candidate.head_sha,development_run_id:development,run_id:randomUUID(),
    criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)};
  const binding=author.authorBinding(task);
  const child={id:binding.author_task_id,parent_task_id:id,status:'in_progress',executor_kind:'external-worker',
    task_type:'codex_test_gen',claimed_by:author.OWNER,payload:{registered_qa_author:binding}};
  const pull={repo,pr:binding.pr,base,head:binding.head,changed_files:1,state:'OPEN',merged:false,base_ref:'refs/heads/main',
    ...(headed && {head_ref:branch})};
  const ledger={readTask:async key=>structuredClone(key===id?task:child),readPullRequest:async()=>({...pull}),
    readGitHub:async()=>[{filename:'config.json',patch:'state changed from draft to ready'}]};
  const {criteria,...wire}=binding;
  const pin={...wire,phase:'case-author',run_id:author.authorRunId(task,binding,0)};
  const location=path.join(root,'registry'); fs.mkdirSync(location,{mode:0o700});
  const registry=createPotetoQaCaseRegistry({root:location,ownerUid:process.getuid(),readerGid:process.getgid(),
    protectParents:false,lookupRegisteredRepo:name=>name===repo?{repo}:null});
  const readCase=key=>{try{return registry.read(key).registration;}catch(error){if(error.message!=='poteto_qa_case_unknown')throw error;return null;}};
  const keyFor=()=>({repo,task_id:id,candidate_revision:binding.head,criterion});
  const keys=generateKeyPairSync('ed25519'), reviewKeys=generateKeyPairSync('ed25519');
  const runJudge=vi.fn(async(prompt, instructions)=>{
    const input=JSON.parse(prompt);
    const reply=instructions.includes('验收用例作者')?{proposals:[{criterion,assertion}]}:
      {approved:true,proposals_sha256:input.proposals_sha256};
    return {stdin_sha256:hash(prompt),stdout:native(reply)};
  });
  for(const [revision,state] of [[base,'draft'],[binding.head,'ready']]) {
    fs.mkdirSync(path.join(root,revision));fs.writeFileSync(path.join(root,revision,'config.json'),JSON.stringify({state,...(firstCriterion && {enabled:state==='ready'})}));
  }
  function execute(bytes,revision){
    const filename=path.join(root,'fixture.cjs');fs.writeFileSync(filename,bytes);
    return spawnSync(process.execPath,[filename],{cwd:path.join(root,revision),encoding:'utf8',env:{PATH:'/usr/bin:/bin'}}).status;
  }
  const workspaceReplay=createRegistrationReplay({cfg:{after_merge:[]},ledger,
    runAsQa:r=>replayReviewedCases(r,{readManifest:options.lookupRepo,probeFactory:({loadRegistration})=>async input=>({
      ...input,observations:input.criteria.map(({criterion})=>{
        const item=loadRegistration({repo:input.repo,task_id:input.task_id,candidate_revision:input.candidate_revision,criterion});
        const bytes=Buffer.from(JSON.stringify({revision:input.revision,fixture_sha256:item.case.fixture_sha256,
          case_id:item.case.id,task_input_sha256:input.stdin_sha256,exit_code:execute(item.case.fixtureBytes,input.revision)}));
        return {criterion,case_pin:item.registration.case_pin,bytes};
      }),
    })})});
  const register=vi.fn(envelope=>registerReviewedCases({envelope,key:reviewKeys.publicKey,ledger,
    replay:workspace ? r=>workspaceReplay(r) : async(r,entries)=>entries.map(({registration,case:item})=>({criterion:registration.criterion,fixture_sha256:item.fixture_sha256,
      base_revision:r.base,head_revision:r.head,base_exit:execute(item.fixtureBytes,r.base),head_exit:execute(item.fixtureBytes,r.head)})),
    save:async({registration,case:item})=>{
      const name=path.join(root,'reviewed-case.cjs');fs.writeFileSync(name,item.fixtureBytes);
      return registry.register({...keyFor(),criterion:registration.criterion,case_id:registration.case_id,argv:item.argv,fixture:name,...(item.runtime && {runtime:item.runtime})});
    }}));
  const options={ledger,runJudge,reviewKey:reviewKeys.privateKey,afterMerge:stage.pending_criteria,readCase,
    lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),register};
  return {pin,options,task,registry,keys,reviewKeys,execute,keyFor,criterion,root,child,pull};
}

export { fixture, hash, native, work };
