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
import { authorFailureDiagnostic, authorFailureExitCode, authorMissingCases } from './poteto-qa-author.mjs';
import { registerReviewedCases } from './poteto-qa-registrar.mjs';
import { openReplayCapture } from './poteto-qa-replay-capture.mjs';
import { issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';

const work = [];
afterEach(()=>{for(const dir of work.splice(0)) fs.rmSync(dir,{recursive:true,force:true});});
const hash = text => createHash('sha256').update(text).digest('hex');
const native = (item,id=randomUUID())=>[{type:'thread.started',thread_id:id},{type:'turn.started'},
  {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(item)}},{type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n');

function fixture({ headed = false, authorize, brainImage, criterionOverride, beforeReplay } = {}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'protected-qa-author-'));
  work.push(root);
  const repo=headed ? 'perfectuser21/cecelia' : 'perfectuser21/zenithjoy-skills';
  const id=randomUUID(), base='b'.repeat(40), development=headed ? null : randomUUID();
  const result=codingStageReceipt(id), candidate=result.ship_candidate;
  const criterion=criterionOverride ?? '配置文件 config.json 的 state 读取为 ready';
  const assertion=brainImage ? {kind:'node_behavior',
    source:"const config = require(process.cwd() + '/config.json'); process.exit(config.state === 'ready' ? 0 : 1);"}
    : {kind:'json_scalar',path:'config.json',pointer:['state'],equals:'ready'};
  candidate.repo=repo; candidate.pr_url=`https://github.com/${repo}/pull/${candidate.pr_number}`;
  const stage=result.coding_pathway_stage_verification;
  stage.pr_url=candidate.pr_url; stage.evidence[0].criterion=criterion;
  result.coding_pathway_selection.acceptance[0]=criterion;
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
  const pull={repo,pr:binding.pr,base,head:binding.head,state:'OPEN',merged:false,base_ref:'refs/heads/main',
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
    fs.mkdirSync(path.join(root,revision));fs.writeFileSync(path.join(root,revision,'config.json'),JSON.stringify({state}));
  }
  function execute(bytes,revision){
    const filename=path.join(root,'fixture.cjs');fs.writeFileSync(filename,bytes);
    return spawnSync(process.execPath,[filename],{cwd:path.join(root,revision),encoding:'utf8',env:{PATH:'/usr/bin:/bin'}}).status;
  }
  const register=vi.fn(envelope=>registerReviewedCases({envelope,key:reviewKeys.publicKey,ledger,authorize:authorize ?? (() => brainImage),
    replay:async(r,entries)=>{
      beforeReplay?.(envelope);
      return entries.map(({registration,case:item})=>({criterion:registration.criterion,fixture_sha256:item.fixture_sha256,
        base_revision:r.base,head_revision:r.head,base_exit:execute(item.fixtureBytes,r.base),head_exit:execute(item.fixtureBytes,r.head),
        ...(item.runtime && {case_pin:registration.case_pin.value})}));
    },
    save:async({registration,case:item})=>{
      const name=path.join(root,'reviewed-case.cjs');fs.writeFileSync(name,item.fixtureBytes);
      return registry.register({...keyFor(),case_id:registration.case_id,argv:item.argv,fixture:name,
        ...(item.runtime && {runtime:item.runtime})});
    }}));
  const options={ledger,runJudge,reviewKey:reviewKeys.privateKey,afterMerge:criteria.slice(1),readCase,
    lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),register,readEntry:registry.read};
  return {pin,options,task,registry,keys,reviewKeys,execute,keyFor,criterion,root,child,pull};
}

it('补件登记在完成重放后复核同一签名身份的路由授权', async () => {
  const sent = [];
  const authorize = binding => {
    sent.push({ repo: binding.repo, task_id: binding.task_id, pr: binding.pr, base: binding.base, head: binding.head });
    if (sent.length === 3) throw Error('qa_registrar_scope_denied');
  };
  const { pin, options, keyFor } = fixture({ headed: true, authorize });
  await expect(authorMissingCases(pin, options)).rejects.toThrow('poteto_qa_case_author_registration_unconfirmed');
  const pinned = { repo: pin.repo, task_id: pin.task_id, pr: pin.pr, base: pin.base, head: pin.head };
  expect(sent).toEqual([pinned, pinned, pinned]);
  expect(options.readCase(keyFor())).toBeNull();
});

it('自动作者根据受保护登记核对带 Brain 镜像的回执', async () => {
  const brainImage = 'sha256:' + 'a'.repeat(64);
  const { pin, options, registry, keyFor } = fixture({ headed: true, brainImage });
  const result = await authorMissingCases(pin, options);
  const stored = registry.read(keyFor());
  expect(result.registrations[0].case_pin).toEqual(stored.registration.case_pin);
  expect(stored.case.runtime).toEqual({ profile: 'brain-source-dependencies/v1', image: brainImage, base: pin.base });
  for (const [, instructions] of options.runJudge.mock.calls) {
    expect(instructions).toContain('/app/node_modules');
    expect(instructions).toContain('127.0.0.1');
    expect(instructions).toContain('125');
  }
});

it.each([
  ['调用必须有内部鉴权，未配置项目密钥时关闭，调用方不得注入凭据、工具或运行环境', '已鉴权的控制请求'],
  ['处理上游失败和超时；回执区分会话及清理结果', '真实的 AbortSignal'],
])('独立作者和评审者获得对应实际行为验证条件 %s', async (criterionOverride, notes) => {
  const { pin, options } = fixture({ headed: true, criterionOverride });
  await expect(authorMissingCases(pin, options)).resolves.toMatchObject({ status: 'registered' });
  expect(options.runJudge).toHaveBeenCalledTimes(2);
  for (const [, instructions] of options.runJudge.mock.calls) {
    expect(instructions).toContain('packages/brain/server.js');
    expect(instructions).toContain(notes);
  }
});

it('独立验签和实时身份确认先于私有取证与重放', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-authored-capture-'));
  work.push(root);
  const directory = path.join(root, 'capture'), file = path.join(directory, 'envelope.json');
  const collector = openReplayCapture(directory, { ownerUid:process.getuid(), protect:() => {} });
  const beforeReplay = vi.fn(envelope => collector.capture(envelope, Date.now() + 60000));
  const { pin, options, child } = fixture({ headed:true, beforeReplay });
  try {
    await expect(options.register({ body:'e30', signature:'z'.repeat(86) })).rejects.toThrow('qa_registrar_review_invalid');
    expect(fs.existsSync(file)).toBe(false);
    expect(beforeReplay).not.toHaveBeenCalled();
    await expect(authorMissingCases(pin, options)).resolves.toMatchObject({ status:'registered' });
    expect(beforeReplay).toHaveBeenCalledTimes(1);
    const original = fs.readFileSync(file, 'utf8');
    child.status = 'completed';
    await expect(options.register(JSON.parse(original).envelope)).rejects.toThrow('qa_registrar_authority_changed');
    expect(beforeReplay).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  } finally { collector.close(); }
});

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

it.runIf(process.env.POTETO_REAL_CASE_AUTHOR === '1')('原生无工具 Codex 双会话复核后在独立目录登记',async()=>{
  const {pin,options,root}=fixture();
  const session=createReadOnlyQaSession({actor:'fixture:independent-qa',codexBin:process.env.QA_TEST_CODEX_BIN,
    codexAuth:{mode:'subscription',home:process.env.QA_TEST_AUTH_HOME},model:process.env.QA_TEST_MODEL,
    scratchRoot:root,timeoutMs:120000});
  const threads=[];
  options.runJudge=async(prompt,instructions)=>{
    const turn=await session(prompt,instructions);
    threads.push(JSON.parse(turn.stdout.trim().split('\n')[0]).thread_id);
    return turn;
  };
  const result=await authorMissingCases(pin,options);
  expect(new Set(threads).size).toBe(2);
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

it.each([
  ['input', 'native_input_unconfirmed'],
  ['stream', 'native_stream_invalid'],
  ['turn', 'native_turn_invalid'],
  ['verdict', 'native_verdict_invalid'],
  ['digest', 'review_proposals_digest_mismatch'],
  ['target', 'review_feedback_target_mismatch'],
])('为同一个退出码 87 收敛 %s 的本地诊断，不记录正文', async (problem, reason) => {
  const { pin, options } = fixture();
  const original = options.runJudge;
  const secret = 'SECRET_RAW_CONTENT';
  options.runJudge = async (prompt, instructions) => {
    if (instructions.includes('验收用例作者')) return original(prompt, instructions);
    const { proposals_sha256 } = JSON.parse(prompt);
    const result = { stdin_sha256: hash(prompt), stdout: native({ approved: true, proposals_sha256 }) };
    if (problem === 'input') return { ...result, stdin_sha256: secret };
    if (problem === 'stream') return { ...result, stdout: secret };
    if (problem === 'turn') return { ...result, stdout: '{"type":"error","message":"' + secret + '"}' };
    if (problem === 'verdict') {
      const events = result.stdout.split('\n').map(line => JSON.parse(line));
      events[2].item.text = secret;
      return { ...result, stdout: events.map(event => JSON.stringify(event)).join('\n') };
    }
    if (problem === 'digest') return { ...result, stdout: native({ approved: true, proposals_sha256: secret }) };
    return { ...result, stdout: native({ approved: false, proposals_sha256, feedback: {
      kind: 'repairable', reason: 'weak_assertion', criterion_sha256: secret, proposal_sha256: 'e'.repeat(64),
    } }) };
  };
  const error = await authorMissingCases(pin, options).catch(value => value);
  expect(authorFailureExitCode(error)).toBe(87);
  const diagnostic = authorFailureDiagnostic?.(error);
  expect(diagnostic).toEqual({ source: 'launcher', role: 'review', reason });
  expect(JSON.stringify(diagnostic)).not.toContain(secret);
  expect(options.register).not.toHaveBeenCalled();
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
function reviewRepair(mode) {
  const f=fixture();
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
      response={material_change:mode!=='unrelated',criterion_sha256:mode==='material-binding'?'0'.repeat(64):target,
        previous_proposal_sha256:input.previous_proposal_sha256,proposal_sha256:input.proposal_sha256,reason:'weak_assertion'};
      if (mode==='same-reviewer') thread=firstThread;
    } else {
      const isFirst=input.proposals[0].assertion.equals==='incomplete';
      const kind=mode==='decision'?'product_decision':mode==='terminal'?'terminal':'repairable';
      const reason={repairable:'weak_assertion',product_decision:'ambiguous_requirement',terminal:'unrelated_scope'}[kind];
      response={approved:!isFirst && !['twice','silent-second'].includes(mode),proposals_sha256:input.proposals_sha256};
      if (!response.approved && (isFirst || mode!=='silent-second')) response.feedback={kind,reason,criterion_sha256:mode==='foreign'?'0'.repeat(64):target,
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

it.each([['duplicate',3],['unrelated',4],['same-reviewer',4],['decision',2],['terminal',2],['foreign',2],['twice',5]])(
  '反馈 %s 保留原拒绝，不继续注册或重复评审',async(mode,turns)=>{
    const f=reviewRepair(mode);
    await expect(authorMissingCases(f.pin,f.options)).rejects.toThrow();
    expect(f.options.runJudge).toHaveBeenCalledTimes(turns);
    expect(f.feedback).toHaveLength(mode==='foreign'?0:mode==='twice'?2:1);
    expect(f.options.register).not.toHaveBeenCalled();
  });

it.each([
  ['duplicate', 'author', 'revision_fixture_unchanged'],
  ['unrelated', 'material', 'material_rejected'],
  ['material-binding', 'material', 'material_binding_mismatch'],
  ['silent-second', 'review', 'revision_rejected_without_feedback'],
  ['twice', 'review', 'revision_rejected_with_feedback'],
])('88 的 %s 保留固定原因且不记录任何模型正文', async (mode, role, reason) => {
  const f = reviewRepair(mode);
  const error = await authorMissingCases(f.pin, f.options).catch(error => error);
  expect(authorFailureExitCode(error)).toBe(88);
  expect(authorFailureDiagnostic(error)).toEqual({ source: 'launcher', role, reason });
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
