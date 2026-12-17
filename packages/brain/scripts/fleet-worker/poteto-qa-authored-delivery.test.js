import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import author from './qa-author-contract.cjs';
import { createPotetoQaCaseRegistry } from './poteto-qa-cases.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { authorFailureExitCode, authorMissingCases } from './poteto-qa-author.mjs';
import { registerReviewedCases } from './poteto-qa-registrar.mjs';
import { issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { contextCases } from './qa-author-context-cases.js';

const work = [];
afterEach(()=>{for(const dir of work.splice(0)) fs.rmSync(dir,{recursive:true,force:true});});
const hash = text => createHash('sha256').update(text).digest('hex');
const native = (item,id=randomUUID())=>[{type:'thread.started',thread_id:id},{type:'turn.started'},
  {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(item)}},{type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n');

function fixture({ headed = false, firstCriterion } = {}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'protected-qa-author-'));
  work.push(root);
  const repo=headed ? 'perfectuser21/cecelia' : 'perfectuser21/zenithjoy-skills';
  const id=randomUUID(), base='b'.repeat(40), development=headed ? null : randomUUID();
  const result=codingStageReceipt(id), candidate=result.ship_candidate;
  const criterion='配置文件 config.json 的 state 读取为 ready';
  const assertion={kind:'json_scalar',path:'config.json',pointer:['state'],equals:'ready'};
  candidate.repo=repo; candidate.pr_url=`https://github.com/${repo}/pull/${candidate.pr_number}`;
  const stage=result.coding_pathway_stage_verification;
  stage.pr_url=candidate.pr_url; stage.evidence[0].criterion=criterion;
  result.coding_pathway_selection.acceptance[0]=criterion;
  if (firstCriterion) {
    result.coding_pathway_selection.acceptance.unshift(firstCriterion);
    stage.evidence.unshift({...stage.evidence[0],criterion:firstCriterion});
  }
  const branch='cp-headed-delivery';
  const task={id,task_type:headed ? 'dev' : 'codex_dev',status:'in_progress',
    executor_kind:headed ? 'headed-session' : 'external-worker',claimed_by:candidate.actor,result,
    payload:headed
      ? {repo:'cecelia',work_kind:'coding_mutation',mode:'headed',headed_manual:'true',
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
  const register=vi.fn(envelope=>registerReviewedCases({envelope,key:reviewKeys.publicKey,ledger,
    replay:async(r,entries)=>entries.map(({registration,case:item})=>({criterion:registration.criterion,fixture_sha256:item.fixture_sha256,
      base_revision:r.base,head_revision:r.head,base_exit:execute(item.fixtureBytes,r.base),head_exit:execute(item.fixtureBytes,r.head)})),
    save:async({registration,case:item})=>{
      const name=path.join(root,'reviewed-case.cjs');fs.writeFileSync(name,item.fixtureBytes);
      return registry.register({...keyFor(),criterion:registration.criterion,case_id:registration.case_id,argv:item.argv,fixture:name,...(item.runtime && {runtime:item.runtime})});
    }}));
  const options={ledger,runJudge,reviewKey:reviewKeys.privateKey,afterMerge:stage.pending_criteria,readCase,
    lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),register};
  return {pin,options,task,registry,keys,reviewKeys,execute,keyFor,criterion,root,child,pull};
}

it.each([{ headed: false },{ headed: true }])('从冻结缺项到原候选 Ed25519 独立验收回执（交互式：$headed）',async(mode)=>{
  const {pin,options,task,registry,keys,reviewKeys,execute,keyFor,criterion}=fixture(mode);
  const registered=await authorMissingCases(pin,options);
  expect(registered.registrations[0]).toMatchObject({criterion,case_id:expect.stringMatching(/^reviewed-/)});
  expect(options.runJudge).toHaveBeenCalledTimes(2);
  const saved=registry.read(keyFor());
  const stdin=JSON.stringify(task.result.coding_pathway_selection.acceptance), qaRun=randomUUID();
  const proof=await issuePotetoQa({pin:{task_id:pin.task_id,repo:pin.repo,base:pin.base,head:pin.head,pr:pin.pr,
    development_run_id:pin.development_run_id,criteria_sha256:pin.criteria_sha256,run_id:qaRun},
    qaActor:'protected:qa',stdin,afterMerge:options.afterMerge},{
    ...options.ledger,signingKey:keys.privateKey,writeProof:async({independent_e2e})=>{
      task.result.independent_e2e=independent_e2e;return true;
    },
    runRevision:async(req)=>{
      const exit=execute(fs.readFileSync(saved.case.fixture),req.revision);
      const observation={criterion,case_id:saved.case.id,case_pin:saved.registration.case_pin,passed:exit===0,
        observation:'exit='+exit,bytes:Buffer.from('config-state-exit='+exit)};
      const result={actor:req.qa_actor,repo:req.repo,revision:req.revision,qa_run_id:req.qa_run_id,stdin_sha256:hash(req.stdin),
        code:0,provider:'codex',observations:[observation]};
      return {...result,stdout:native({verdict:exit?'FAIL':'PASS',evidence_sha256:potetoQaObservationDigest(result)})};
    }});
  expect(task.result.independent_e2e).toEqual(proof);
  expect(verify(null,Buffer.from(proof.body,'base64url'),keys.publicKey,Buffer.from(proof.signature,'base64url'))).toBe(true);
  expect(verify(null,Buffer.from(proof.body,'base64url'),reviewKeys.publicKey,Buffer.from(proof.signature,'base64url'))).toBe(false);
  expect(JSON.parse(Buffer.from(proof.body,'base64url'))).toMatchObject({qa_run_id:qaRun,development_run_id:pin.development_run_id,head:pin.head,repo:pin.repo});
});

it('Cecelia 交互式候选的分支与 GitHub 读回不一致时不登记',async()=>{
  const {pin,options,pull}=fixture({headed:true});
  pull.head_ref='cp-wrong-branch';
  await expect(authorMissingCases(pin,options)).rejects.toThrow('identity');
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it.each([false,true])('受管作者先读同一候选的独立阶段回执，再处理真正缺少的合前用例（含现行后置：%s）', async legacy=>{
  const {pin,options,task,criterion}=fixture({headed:true});
  const pending=task.result.coding_pathway_stage_verification.pending_criteria;
  expect(pending.length).toBeGreaterThan(0);
  options.afterMerge=legacy?[pending[1]]:[];
  options.readStageApproval=vi.fn(async context=>{
    expect(context.identity).toMatchObject({task_id:pin.task_id,repo:pin.repo,pr:pin.pr,base:pin.base,head:pin.head});
    expect(context.stagePending).toEqual(pending);
    return {pending_criteria:legacy?[pending[0]]:pending,receipt_sha256:'a'.repeat(64)};
  });
  await expect(authorMissingCases(pin,options)).resolves.toMatchObject({status:'registered',head:pin.head});
  expect(options.readStageApproval).toHaveBeenCalled();
  expect(JSON.parse(options.runJudge.mock.calls[0][0]).missing).toEqual([criterion]);
});

it('根阶段登记忙沿正常作者的有界重试，拒绝响应仍按终态处理',async()=>{
  const {pin,options}=fixture({headed:true});
  for (const [reason,expected] of [['qa_stage_submit_unavailable',89],['qa_stage_submit_rejected',90]]) {
    options.readStageApproval=async()=>{ throw Error(reason); };
    let failure;
    try { await authorMissingCases(pin,options); } catch (error) { failure=error; }
    expect(authorFailureExitCode(failure)).toBe(expected);
    expect(author.retryableAuthorOutcome(author.authorOutcome(expected,null,true))).toBe(expected===89);
  }
  expect(options.runJudge).not.toHaveBeenCalled();
});

it.runIf(process.env.POTETO_REAL_CASE_AUTHOR === '1')('原生无工具 Codex 独立会话复核后在隔离目录登记',async()=>{
  const {pin,options,root}=fixture();
  const session=createReadOnlyQaSession({actor:'fixture:independent-qa',codexBin:process.env.QA_TEST_CODEX_BIN,
    codexAuth:{mode:'subscription',home:process.env.QA_TEST_AUTH_HOME},model:process.env.QA_TEST_MODEL,
    scratchRoot:root,timeoutMs:120000});
  const threads=[],feedback=[];
  options.ledger.readGitHub=async()=>[{filename:'config.json',
    patch:'@@ -1 +1 @@\n-{"state":"draft"}\n+{"state":"ready"}'}];
  options.recordFeedback=(_,event)=>feedback.push(event);
  options.runJudge=async(prompt,instructions,format)=>{
    const turn=await session(prompt,instructions,format);
    threads.push(JSON.parse(turn.stdout.trim().split('\n')[0]).thread_id);
    return turn;
  };
  const result=await authorMissingCases(pin,options);
  expect(threads).toHaveLength(feedback.length ? 5 : 2);
  expect(new Set(threads).size).toBe(threads.length);
  if (feedback.length) expect(feedback).toMatchObject([{round:0,kind:'repairable'},{round:1,kind:'approved'}]);
  expect(result).toMatchObject({status:'registered',head:pin.head,author_task_id:pin.author_task_id});
},260000);

it('作者收到旧的合法 run，在新的退避轮次也不能继续注册',async()=>{
  const {pin,options,child}=fixture();
  child.result={qa_author_retry:{attempt:1}};
  await expect(authorMissingCases(pin,options)).rejects.toThrow('identity');
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('独立 reviewer 拒绝无业务语义的提案时不能登记',async()=>{
  const {pin,options}=fixture(); const generate=options.runJudge;
  options.runJudge=async(prompt,instructions)=> instructions.includes('验收用例作者')?generate(prompt,instructions):
    {stdin_sha256:hash(prompt),stdout:native({approved:false,proposals_sha256:JSON.parse(prompt).proposals_sha256})};
  await expect(authorMissingCases(pin,options)).rejects.toThrow('review_rejected');
  expect(options.register).not.toHaveBeenCalled();
});

it('受控重放要求基线红、候选绿；空断言重放不产生登记',async()=>{
  const {pin,options,root}=fixture();
  fs.writeFileSync(path.join(root,pin.base,'config.json'),JSON.stringify({state:'ready'}));
  await expect(authorMissingCases(pin,options)).rejects.toThrow('replay_failed');
  expect(fs.readdirSync(path.join(root,'registry'))).toEqual([]);
});


it.each([
  ['empty_proposal',85],['invalid_proposal',92],['author_unavailable',83],['author_invalid',84],
  ['review_unavailable',86],['review_invalid',87],['review_rejected',88],['registration_rejected',90],
  ['registration_unavailable',89],['unconfirmed_receipt',91],
])('作者在可信调用位置分类 %s 的退出状态',async(problem,exitCode)=>{
  const {pin,options}=fixture(), original=options.runJudge;
  options.runJudge=async(prompt,instructions)=>{
    const isAuthor=instructions.includes('验收用例作者');
    if ((isAuthor && problem==='author_unavailable') || (!isAuthor && problem==='review_unavailable'))
      throw Error('poteto_qa_codex_process_failed');
    if ((isAuthor && problem==='author_invalid') || (!isAuthor && problem==='review_invalid'))
      return {stdout:'secret-model-output',stdin_sha256:hash(prompt)};
    const answer=problem==='empty_proposal' && isAuthor ? {proposals:[]}
      : problem==='invalid_proposal' && isAuthor ? {proposals:[{criterion:JSON.parse(prompt).missing[0],assertion:null}]}
      : problem==='review_rejected' && !isAuthor ? {approved:false,proposals_sha256:JSON.parse(prompt).proposals_sha256} : null;
    return answer ? {stdin_sha256:hash(prompt),stdout:native(answer)} : original(prompt,instructions);
  };
  if (problem==='registration_rejected') options.register=async()=>{throw Error('poteto_qa_case_author_register_rejected');};
  if (problem==='registration_unavailable') options.register=async()=>{throw Error('poteto_qa_case_author_register_unavailable');};
  if (problem==='unconfirmed_receipt') options.register=async()=>({status:'registered'});
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:exitCode});
});

it('原生 fetch 连接中断与连接超时均在上下文读取阶段有界重试',async()=>{
  const server=createServer((req)=>req.socket.destroy());
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const {pin,options}=fixture();
    const url='http://127.0.0.1:'+server.address().port;
    const disconnected=await fetch(url).catch(error=>error);
    expect(disconnected.cause?.code).toBe('UND_ERR_SOCKET');
    const timeout=new TypeError('fetch failed',{cause:Object.assign(new Error(),{code:'UND_ERR_CONNECT_TIMEOUT'})});
    for (const error of [disconnected,timeout]) {
      options.ledger.readTask=async()=>{throw error;};
      const result=await authorMissingCases(pin,options).catch(authorFailureExitCode);
      expect(result).toBe(82);
      expect(author.retryableAuthorOutcome(author.authorOutcome(result,null,true))).toBe(true);
    }
  } finally {
    await new Promise(resolve=>server.close(resolve));
  }
});

const digestJson = value => hash(JSON.stringify(value));
function reviewRepair(mode,options) {
  const f=fixture(options);
  const submitted=[], feedback=[];
  const old={criterion:f.criterion,assertion:{kind:'json_scalar',path:'config.json',pointer:['state'],equals:'incomplete'}};
  const corrected={criterion:f.criterion,assertion:{...old.assertion,equals:'ready'}};
  const same=JSON.parse(JSON.stringify(old)), target=hash(f.criterion);
  const firstThread=randomUUID();
  f.options.recordFeedback=(_,event)=>feedback.push(structuredClone(event));
  f.options.runJudge=vi.fn(async(prompt,instructions)=>{
    const input=JSON.parse(prompt);
    submitted.push(input);
    let response,thread=randomUUID();
    if (instructions.includes('验收用例作者')) {
      response={proposals:[input.previous_proposals ? (mode==='duplicate'?same:corrected) : old]};
      if (!input.previous_proposals) thread=firstThread;
    } else if (input.previous_proposal_sha256) {
      response={material_change:mode!=='unrelated',criterion_sha256:target,
        previous_proposal_sha256:input.previous_proposal_sha256,proposal_sha256:input.proposal_sha256,reason:'weak_assertion'};
      if (mode==='same-reviewer') thread=firstThread;
    } else {
      const isFirst=input.proposals[0].assertion.equals==='incomplete';
      const kind=mode==='decision'?'product_decision':mode==='terminal'?'terminal':'repairable';
      const reason={repairable:'weak_assertion',product_decision:'ambiguous_requirement',terminal:'unrelated_scope'}[kind];
      response={approved:!isFirst && mode!=='twice',proposals_sha256:input.proposals_sha256};
      if (!response.approved) response.feedback={kind,reason,criterion_sha256:mode==='foreign'?'0'.repeat(64):target,
        proposal_sha256:digestJson(input.proposals[0])};
    }
    return {stdin_sha256:hash(prompt),stdout:native(response,thread)};
  });
  return {...f,old,corrected,feedback,submitted,target};
}

it('真正修订的方案经独立核差和新复核，旧拒绝得以保留，仍由真实双快照登记',async()=>{
  const f=reviewRepair('corrected');
  await expect(authorMissingCases(f.pin,f.options)).resolves.toMatchObject({status:'registered'});
  expect(f.feedback).toEqual([
    {round:0,kind:'repairable',reason:'weak_assertion',criterion_sha256:f.target,proposal_sha256:digestJson(f.old)},
    {round:1,kind:'approved',reason:'accepted',criterion_sha256:f.target,proposal_sha256:digestJson(f.corrected)},
  ]);
  expect(f.options.runJudge).toHaveBeenCalledTimes(5);
  expect(f.options.register).toHaveBeenCalledTimes(1);
  expect(f.registry.read(f.keyFor()).registration.criterion).toBe(f.criterion);
});

it.each([
  ['通过双快照', null],
  ['错绑其他项', /review_response_invalid/],
  ['拒绝整组', /review_rejected/],
  ['批准与否决冲突', /review_response_invalid/],
])('多判据二轮复核标明修订目标并保留全部提案，%s',async(mode,expected)=>{
  const other={criterion:'配置文件 config.json 的 enabled 为 true',
    assertion:{kind:'json_scalar',path:'config.json',pointer:['enabled'],equals:true}};
  const f=reviewRepair('corrected',{firstCriterion:other.criterion});
  const judge=f.options.runJudge;
  const reviews=[];
  f.options.runJudge=async(prompt,instructions,role)=>{
    const input=JSON.parse(prompt);
    if (role==='case-review') {
      reviews.push(input);
      if (reviews.length===2 && !expected) {
        expect(input.proposals).toEqual([other,f.corrected]);
        return {stdin_sha256:hash(prompt),stdout:native({approved:true,proposals_sha256:input.proposals_sha256,feedback:null})};
      }
      const rejected=input.targets[reviews.length===1 ? 1 : 0];
      const approved=reviews.length===2 && mode==='批准与否决冲突';
      return {stdin_sha256:hash(prompt),stdout:native({approved,proposals_sha256:input.proposals_sha256,
        feedback:reviews.length===2 && mode==='拒绝整组' ? null : {kind:'repairable',reason:'weak_assertion',...rejected}})};
    }
    if (role==='case-material') return judge(prompt,instructions);
    if (input.previous_proposals) {
      expect(input.missing).toEqual([f.old.criterion]);
      expect(input.previous_proposals).toEqual([f.old]);
    }
    return {stdin_sha256:hash(prompt),stdout:native({proposals:input.previous_proposals ? [f.corrected] : [other,f.old]})};
  };
  const result=authorMissingCases(f.pin,f.options);
  if (expected) {
    await expect(result).rejects.toThrow(expected);
    expect(f.feedback).toHaveLength(1);
    expect(f.options.register).not.toHaveBeenCalled();
    for (const criterion of [other.criterion,f.criterion]) {
      expect(f.options.readCase({...f.keyFor(),criterion})).toBeNull();
    }
  } else {
    const registered=await result;
    expect(registered.registrations.map(r=>r.criterion)).toEqual([other.criterion,f.criterion]);
    expect(f.feedback.map(r=>r.kind)).toEqual(['repairable','approved']);
    for (const criterion of [other.criterion,f.criterion]) {
      expect(f.registry.read({...f.keyFor(),criterion}).registration.criterion).toBe(criterion);
    }
  }
  expect(reviews).toHaveLength(2);
  expect(reviews[0]).not.toHaveProperty('revised_target');
  const revised={criterion_sha256:f.target,proposal_sha256:digestJson(f.corrected)};
  expect(reviews[1].targets).toEqual([{criterion_sha256:hash(other.criterion),proposal_sha256:digestJson(other)},revised]);
  expect(reviews[1].revised_target).toEqual(revised);
});

it.each([['duplicate',3],['unrelated',4],['same-reviewer',4],['decision',2],['terminal',2],['foreign',2],['twice',5]])(
  '反馈 %s 保留原拒绝，不继续注册或重复评审',async(mode,turns)=>{
    const f=reviewRepair(mode);
    await expect(authorMissingCases(f.pin,f.options)).rejects.toThrow();
    expect(f.options.runJudge).toHaveBeenCalledTimes(turns);
    expect(f.feedback).toHaveLength(mode==='foreign'?0:mode==='twice'?2:1);
    expect(f.options.register).not.toHaveBeenCalled();
  });

function schemaSession(script) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'qa-schema-')); work.push(root);
  const authHome=path.join(root,'auth'),bin=path.join(root,'judge');
  fs.mkdirSync(authHome,{mode:0o700});
  fs.writeFileSync(path.join(authHome,'auth.json'),'{"auth_mode":"apikey","OPENAI_API_KEY":"fixture-only"}',{mode:0o600});
  fs.writeFileSync(bin,'#!/usr/bin/env node\n'+script,{mode:0o700});
  return createReadOnlyQaSession({actor:'fixture:qa',codexBin:bin,codexAuth:{mode:'api-only',home:authHome},
    scratchRoot:root,model:'fixture'});
}

it('独立复核调用原生模型的有限字段 schema，保留无工具隔离和真实拒绝原因',async()=>{
  const f=reviewRepair('decision'), stub=f.options.runJudge;
  const session=schemaSession(`const fs=require('node:fs'), assert=require('node:assert/strict'), args=process.argv;
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const i=args.indexOf('--output-schema'); assert(i>0);
const schema=JSON.parse(fs.readFileSync(args[i+1],'utf8'));
const rejected=schema.properties.feedback.anyOf.find(x=>x.type==='object');
assert.equal(schema.additionalProperties,false); assert.equal(rejected.additionalProperties,false);
assert(rejected.properties.kind.enum.includes('product_decision'));
assert(rejected.properties.reason.enum.includes('ambiguous_requirement'));
assert(!rejected.properties.reason.enum.includes('arbitrary model text')); assert(args.includes('shell_tool'));
const decision={approved:false,proposals_sha256:input.proposals_sha256,
feedback:{kind:'product_decision',reason:'ambiguous_requirement',...input.targets[0]}};
process.stdout.write([{type:'thread.started',thread_id:require('node:crypto').randomUUID()},{type:'turn.started'},
{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(decision)}},{type:'turn.completed'}].map(e=>JSON.stringify(e)).join('\\n'));
`);
  f.options.runJudge=(prompt,instructions,...rest)=>instructions.includes('验收用例作者')?stub(prompt,instructions):session(prompt,instructions,...rest);
  await expect(authorMissingCases(f.pin,f.options)).rejects.toMatchObject({authorExitCode:88});
  expect(f.feedback[0]?.reason).toBe('ambiguous_requirement');
});

it('核差模型以原输入同一摘要和原因作答，保留独立判断实质变更的自由',async()=>{
  const f=reviewRepair('corrected'), stub=f.options.runJudge;
  const session=schemaSession(`const fs=require('node:fs'),assert=require('node:assert/strict'),args=process.argv;
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
const reply={material_change:true};
assert.deepEqual(schema.properties.material_change,{type:'boolean'});
for(const name of ['criterion_sha256','previous_proposal_sha256','proposal_sha256','reason']){
  assert.deepEqual(schema.properties[name].enum,[input[name]]); reply[name]=input[name];
}
process.stdout.write([{type:'thread.started',thread_id:require('node:crypto').randomUUID()},{type:'turn.started'},
{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(reply)}},{type:'turn.completed'}].map(e=>JSON.stringify(e)).join('\\n'));
`);
  f.options.runJudge=(prompt,instructions,...options)=>JSON.parse(prompt).previous_proposal_sha256?
    session(prompt,instructions,...options):stub(prompt,instructions);
  await expect(authorMissingCases(f.pin,f.options)).resolves.toMatchObject({status:'registered'});
  expect(f.feedback.map(e=>e.kind)).toEqual(['repairable','approved']);
});

it('首次作者与另一个复核会话从可信输入读到同一 Node 用例执行合同',async()=>{
  const f=fixture();
  const original=f.options.runJudge;
  const seen=[];
  f.options.runJudge=async(prompt,instructions,...rest)=>{
    const input=JSON.parse(prompt);
    seen.push({runtime:input.node_behavior_runtime,review:Array.isArray(input.proposals)});
    return original(prompt,instructions,...rest);
  };
  await expect(authorMissingCases(f.pin,f.options)).resolves.toMatchObject({status:'registered'});
  expect(seen.map(item=>item.review)).toEqual([false,true]);
  const runtime={snapshot:'/workspace',fixture:'/tmp/poteto-qa-case',module_base:'/workspace',format:'commonjs',network:false};
  for(const item of seen) expect(item.runtime).toMatchObject(runtime);
});

contextCases(fixture);

it('二轮复核输出格式绑定整组与修订目标摘要，保留整组否决并拒绝登记',async()=>{
  const f=reviewRepair('twice'), stub=f.options.runJudge;
  const snapshot=path.join(f.root,'second-review.json');
  const session=schemaSession(`const fs=require('node:fs'),args=process.argv;
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
fs.writeFileSync(${JSON.stringify(snapshot)},JSON.stringify({schema,target:input.revised_target,digest:input.proposals_sha256}));
const decision={approved:false,proposals_sha256:input.proposals_sha256,
  feedback:{kind:'repairable',reason:'weak_assertion',...input.revised_target}};
process.stdout.write([{type:'thread.started',thread_id:require('node:crypto').randomUUID()},{type:'turn.started'},
{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(decision)}},{type:'turn.completed'}].map(e=>JSON.stringify(e)).join('\\n'));
`);
  f.options.runJudge=(prompt,instructions,format)=>format==='case-review' && JSON.parse(prompt).revised_target
    ? session(prompt,instructions,format) : stub(prompt,instructions,format);
  await expect(authorMissingCases(f.pin,f.options)).rejects.toMatchObject({authorExitCode:88});
  expect(f.options.register).not.toHaveBeenCalled();
  expect(f.feedback.map(row=>row.round)).toEqual([0,1]);
  const {schema,target,digest}=JSON.parse(fs.readFileSync(snapshot,'utf8'));
  expect(target).toEqual({criterion_sha256:f.target,proposal_sha256:digestJson(f.corrected)});
  expect(schema.properties.approved).toEqual({type:'boolean'});
  const choices=schema.properties.feedback.anyOf;
  expect(choices).toContainEqual({type:'null'});
  const rejected=choices.find(x=>x.type==='object');
  expect({
    group:schema.properties.proposals_sha256.enum,
    criterion:rejected.properties.criterion_sha256.enum,
    proposal:rejected.properties.proposal_sha256.enum,
  }).toEqual({group:[digest],criterion:[target.criterion_sha256],proposal:[target.proposal_sha256]});
});

it.each(['duplicate','mixed','missing','invalid'])('二轮目标 %s 时在调用原生模型前拒绝',async mode=>{
  const first={criterion_sha256:hash('a'),proposal_sha256:hash('one')};
  const second={criterion_sha256:hash('b'),proposal_sha256:hash('two')};
  const input={proposals_sha256:hash('group'),targets:[first,second],revised_target:first};
  if(mode==='duplicate')input.targets.push(first);
  if(mode==='mixed')input.revised_target={...first,proposal_sha256:second.proposal_sha256};
  if(mode==='missing')input.revised_target=null;
  if(mode==='invalid')input.proposals_sha256='bad';
  const session=schemaSession("process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('unexpected'));");
  await expect(session(JSON.stringify(input),'fixture','case-review')).rejects.toThrow(/binding_invalid/);
});

it.each([true,false])('真实反馈管道关闭=%s 时准确区分写入失败与整组否决',closePipe=>{
  const {task,child,pull,pin}=fixture({firstCriterion:'配置启用'});
  const criteria=task.result.coding_pathway_selection.acceptance;
  const runner=new URL('./fixtures/qa-author-feedback-pipe.mjs',import.meta.url);
  const run=spawnSync(process.execPath,[fileURLToPath(runner)],{
    input:JSON.stringify({task,child,pull,pin,closePipe}),encoding:'utf8',
    stdio:['pipe','pipe','pipe','pipe'],timeout:10000,
  });
  expect(run.status,run.stderr).toBe(0);
  const {authors,reviews,registered,failure}=JSON.parse(run.stdout);
  expect(registered).toBe(false);
  if(closePipe){
    expect(failure).toBe('poteto_qa_author_feedback_unconfirmed');
    expect(authors).toEqual([criteria]);
    expect(reviews).toHaveLength(1);
    expect(run.output[3]).toBe('');
    return;
  }
  expect(failure).toBe('poteto_qa_case_author_review_rejected');
  expect(authors).toEqual([criteria,[criteria[1]]]);
  expect(reviews).toHaveLength(2);
  expect(reviews[1].revised_target).toEqual(reviews[1].targets[1]);
  expect(reviews[1].proposals[0]).toEqual(reviews[0].proposals[0]);
  expect(reviews[1].proposals[1].assertion.equals).toBe('ready');
  const row=JSON.parse(run.output[3]);
  expect(author.validAuthorFeedback(pin,[row])).toBe(true);
  expect(row).toMatchObject({...reviews[0].targets[1],round:0,reason:'weak_assertion'});
});

it('首轮复核同时批准与退回时停止，不写反馈或登记', async()=>{
  const f=reviewRepair('corrected');
  const generate=f.options.runJudge;
  f.options.runJudge=async(prompt,instructions,format)=>{
    if (format!=='case-review') return generate(prompt,instructions);
    const {proposals_sha256,targets}=JSON.parse(prompt);
    return {stdin_sha256:hash(prompt),stdout:native({approved:true,proposals_sha256,
      feedback:{kind:'repairable',reason:'weak_assertion',...targets[0]}})};
  };
  await expect(authorMissingCases(f.pin,f.options)).rejects.toMatchObject({authorExitCode:87});
  expect(f.feedback).toEqual([]);
  expect(f.options.register).not.toHaveBeenCalled();
  expect(f.options.readCase(f.keyFor())).toBeNull();
});
