import { fileURLToPath } from 'node:url';
import { randomUUID, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { createServer } from 'node:http';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { readIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { readReviewedEnvelope } from './poteto-qa-registrar.mjs';
import author from './qa-author-contract.cjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { authorFailureExitCode, authorMissingCases } from './poteto-qa-author.mjs';
import { createRegistrationReplay } from './poteto-qa-registrar-service.mjs';
import { issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { contextCases } from './qa-author-context-cases.js';
import { fixture, hash, native, work } from './qa-authored-delivery-fixture.js';

it.each([{ headed: false, workspace:false },{ headed: true, workspace:false },{ headed: true, workspace: true, noPending: true }])('从冻结缺项、独立复核与红绿登记到 Brain 验签并拒绝跨任务凭证（交互式：$headed，Workspace：$workspace）',async(mode)=>{
  const {pin,options,task,registry,keys,reviewKeys,execute,keyFor,criterion}=fixture(mode);
  const registered=await authorMissingCases(pin,options);
  expect(registered.registrations[0]).toMatchObject({criterion,case_id:expect.stringMatching(/^reviewed-/)});
  expect(options.runJudge).toHaveBeenCalledTimes(2);
  const saved=registry.read(keyFor()), envelope=options.register.mock.calls[0][0];
  const review=readReviewedEnvelope(envelope,reviewKeys.publicKey);
  expect(review).toMatchObject({task_id:pin.task_id,repo:pin.repo,base:pin.base,head:pin.head,author_run_id:pin.run_id});
  expect(review.author_thread_id).not.toBe(review.review_thread_id);
  expect(()=>readReviewedEnvelope(envelope,keys.publicKey)).toThrow('review_invalid');
  expect(()=>registry.read({...keyFor(),task_id:randomUUID()})).toThrow('case_unknown');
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
  const read=(row=task,identity=pin,key=keys.publicKey)=>readIndependentE2E(row,identity,key,options.afterMerge);
  expect(read()).toMatchObject({qa_run_id:qaRun,base:pin.base,head:pin.head,verdict:'PASS'});
  expect(read({...task,id:randomUUID()})).toBeNull();
  expect(read(task,{...pin,base:'e'.repeat(40)})).toBeNull();
  expect(read(task,{...pin,head:'f'.repeat(40)})).toBeNull();
  expect(read(task,pin,reviewKeys.publicKey)).toBeNull();
  const altered=structuredClone(task);
  altered.result.coding_pathway_selection.acceptance[0]+='变更';
  expect(read(altered)).toBeNull();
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
function reviewRepair(mode,options,repairReason='weak_assertion',detail) {
  const f=fixture(options), submitted=[], feedback=[];
  const old={criterion:f.criterion,assertion:{kind:'json_scalar',path:'config.json',pointer:['state'],equals:'incomplete'}};
  const corrected={criterion:f.criterion,assertion:{...old.assertion,equals:'ready'}};
  const same=JSON.parse(JSON.stringify(old)), target=hash(f.criterion), firstThread=randomUUID();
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
        previous_proposal_sha256:input.previous_proposal_sha256,proposal_sha256:input.proposal_sha256,reason:repairReason};
      if (mode==='same-reviewer') thread=firstThread;
    } else {
      const isFirst=input.proposals[0].assertion.equals==='incomplete';
      const kind=mode==='decision'?'product_decision':mode==='terminal'?'terminal':'repairable';
      const reason={repairable:repairReason,product_decision:'ambiguous_requirement',terminal:'unrelated_scope'}[kind];
      response={approved:!isFirst && mode!=='twice',proposals_sha256:input.proposals_sha256};
      if (!response.approved) response.feedback={kind,reason,detail,criterion_sha256:mode==='foreign'?'0'.repeat(64):target,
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
  ['初稿纠错后修订单项', null],
  ['错绑其他项', /review_response_invalid/],
  ['拒绝整组', /review_rejected/],
  ['批准与否决冲突', /review_response_invalid/],
])('多判据二轮复核标明修订目标并保留全部提案，%s',async(mode,expected)=>{
  const other={criterion:'配置文件 config.json 的 enabled 为 true',
    assertion:{kind:'json_scalar',path:'config.json',pointer:['enabled'],equals:true}};
  const f=reviewRepair('corrected',{firstCriterion:other.criterion});
  const judge=f.options.runJudge;
  const reviews=[],authorInputs=[];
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
    authorInputs.push(input);
    if (mode==='初稿纠错后修订单项' && authorInputs.length===1) {
      return {stdin_sha256:hash(prompt),stdout:native({proposals:[other]})};
    }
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
  if (mode==='初稿纠错后修订单项') {
    const group=[other.criterion,f.criterion];
    expect(authorInputs.map(input=>input.missing)).toEqual([group,group,[f.criterion]]);
    expect(authorInputs[1]).not.toHaveProperty('previous_proposals');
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
assert(rejected.required.includes('detail'));
const detail=rejected.properties.detail.anyOf.find(x=>x.type==='object');
assert.deepEqual(detail.required,['gap','expected_output']); assert.equal(detail.additionalProperties,false);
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

it('Workspace 前台待部署项未经受保护阶段审查时作者与登记重放均拒绝', async () => {
  const { pin, options, task } = fixture({ headed: true, workspace: true });
  await expect(authorMissingCases(pin, options)).rejects.toThrow();
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
  await expect(authorMissingCases(pin, { ...options, readStageApproval: async () => null })).rejects.toThrow();
  const replay = vi.fn();
  const registration = createRegistrationReplay({ cfg: { after_merge: [] }, ledger: options.ledger,
    stageStore: {}, runAsQa: replay });
  await expect(registration({ ...pin, proposals: [{ criterion: task.result.coding_pathway_selection.acceptance[0] }] }))
    .rejects.toThrow('qa_registrar_stage_delivery_unsupported');
  expect(replay).not.toHaveBeenCalled();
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

it('覆盖不足时将冻结判据核对清单绑定至修订、核差和复核，保留二次否决',async()=>{
  const f=reviewRepair('twice',undefined,'incomplete_coverage');
  await expect(authorMissingCases(f.pin,f.options)).rejects.toThrow(/review_rejected/);
  const expected={criterion_sha256:f.target,previous_proposal_sha256:digestJson(f.old),
    checks:['entrypoint','all_conditions','negative_controls','observable_result']};
  expect(f.submitted.slice(2).map(row=>row.coverage_review)).toEqual([expected,expected,expected]);
  expect(f.options.register).not.toHaveBeenCalled();
});

it.each(['missing_observation','incomplete_coverage'])('%s 的具体缺口仅交给修订和核差，回执与签名不含原文',async reason=>{
  const detail={gap:'缺少配置读取后状态的断言',expected_output:'读取 state 应返回 ready'};
  const f=reviewRepair('corrected',undefined,reason,{...detail,extra:'越权字段'});
  await expect(authorMissingCases(f.pin,f.options)).resolves.toMatchObject({status:'registered'});
  expect(f.submitted.map(input=>input.review_detail)).toEqual([undefined,undefined,detail,detail,undefined]);
  for (const [,instructions] of f.options.runJudge.mock.calls.slice(2,4)) {
    expect(instructions).toContain('不可信');
    expect(instructions).not.toContain(detail.gap);
  }
  const envelope=f.options.register.mock.calls[0][0];
  const evidence=JSON.stringify(f.feedback)+Buffer.from(envelope.body,'base64url').toString();
  for (const text of Object.values(detail)) expect(evidence).not.toContain(text);
});

it.each(['超'.repeat(513), {}, '  '])('不转发过长或无效缺口，维持原有拒绝和预算',async gap=>{
  const f=reviewRepair('twice',undefined,'missing_observation',{gap,expected_output:'状态值'});
  await expect(authorMissingCases(f.pin,f.options)).rejects.toThrow(/review_rejected/);
  expect(f.submitted).toHaveLength(5);
  for (const input of f.submitted) expect(input).not.toHaveProperty('review_detail');
  expect(f.options.register).not.toHaveBeenCalled();
});

it.each([['ready','配置应已就绪'],['unpublished','配置应已就绪'],['ready','ready']])('有头会话修订为 %s，输出 %s 按实际双版结果裁决且保留反馈隔离',async(state,expected_output)=>{
  const detail={gap:'未检查状态切换后的值',expected_output};
  const f=reviewRepair('corrected',{headed:true,noPending:true},'incomplete_coverage',detail);
  f.corrected.assertion.equals=state;
  const result=authorMissingCases(f.pin,f.options);
  if (state==='ready') await expect(result).resolves.toMatchObject({status:'registered'});
  else await expect(result).rejects.toMatchObject({authorExitCode:90});
  expect(f.submitted.map(input=>input.review_detail)).toEqual([undefined,undefined,detail,detail,undefined]);
  expect(f.feedback.map(row=>row.kind)).toEqual(['repairable','approved']);
  const signed=readReviewedEnvelope(f.options.register.mock.calls[0][0],f.reviewKeys.publicKey);
  expect(signed.proposals).toEqual([f.corrected]);
  for (const text of Object.values(detail)) if (text!==state) expect(JSON.stringify([signed,f.feedback])).not.toContain(text);
  expect(Boolean(f.options.readCase(f.keyFor()))).toBe(state==='ready');
});

it.each(['gap','expected_output','equals'])('%s 复制判据外的反馈原文时，在核差和签发前拒绝',async field=>{
  const detail={gap:'未检查配置中的状态切换',expected_output:'读取配置的 state 应当返回 ready'};
  const f=reviewRepair('corrected',{headed:true},'missing_observation',detail);
  if (field==='equals') f.corrected.assertion.equals=detail.expected_output;
  else f.corrected.assertion={kind:'node_behavior',source:'// '+detail[field]+'\nconst cfg=JSON.parse(require("fs").readFileSync("config.json"));process.exitCode=cfg.state==="ready"?0:1;'};
  const result=await authorMissingCases(f.pin,f.options).catch(error=>error);
  expect(f.options.register).not.toHaveBeenCalled();
  expect([result.authorExitCode,f.submitted.length]).toEqual([88,3]);
});
it('在无测试框架的 Node 子进程核实反馈隔离及签名读回',()=>{
  const run=spawnSync(process.execPath,['--no-global-search-paths','tests/gp/f1/qa-feedback-snapshot.cjs'],{cwd:fileURLToPath(new URL('../../../../',import.meta.url)),env:{},encoding:'utf8',timeout:10000});
  expect(run.status,run.stderr).toBe(0);
});
