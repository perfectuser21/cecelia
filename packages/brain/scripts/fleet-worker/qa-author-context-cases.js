import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { authorMissingCases } from './poteto-qa-author.mjs';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';

export function contextCases(fixture) {
it('自动作者和复核方只对声明 PostgreSQL 的 Cecelia 验收共享离线数据库约定',async()=>{
  const firstCriterion='隔离 PostgreSQL 的业务行为';
  for (const headed of [false,true]) {
    const {pin,options,registry,keyFor}=fixture({headed,firstCriterion});
    const run=options.runJudge;
    options.runJudge=vi.fn(async (prompt,...rest)=>{
      const reply=await run(prompt,...rest);
      const input=JSON.parse(prompt);
      if (input.proposals) return reply;
      const lines=reply.stdout.split('\n').map(line=>JSON.parse(line));
      const row=lines.find(line=>line.type==='item.completed').item;
      const body=JSON.parse(row.text);
      const assertion=headed ? {kind:'node_behavior',profile:'postgres-1g',
        source:"require('node:assert/strict').equal(require(process.cwd()+'/config.json').enabled,true)"}
        : {kind:'json_scalar',path:'config.json',pointer:['enabled'],equals:true};
      body.proposals.unshift({criterion:firstCriterion,assertion});
      row.text=JSON.stringify(body);
      return {...reply,stdout:lines.map(line=>JSON.stringify(line)).join('\n')};
    });
    await authorMissingCases(pin,options);
    expect(options.runJudge).toHaveBeenCalledTimes(2);
    const saved=registry.read({...keyFor(),criterion:firstCriterion});
    expect(saved.case.runtime?.profile).toBe(headed ? 'postgres-1g' : undefined);
    for (const [input,instructions] of options.runJudge.mock.calls) {
      expect(instructions.includes('postgres-1g')).toBe(headed);
      const pg=JSON.parse(input).postgres_runtime;
      if (headed) expect(pg).toMatchObject({profile:'postgres-1g',PGDATABASE:'cecelia_scratch',network:false});
      else expect(pg).toBeUndefined();
    }
  }
});
it('作者和复核者能分清探针脚本位置与仓库工作目录',async()=>{
  const {pin,options}=fixture();
  await authorMissingCases(pin,options);
  expect(options.runJudge.mock.calls).toHaveLength(2);
  for (const [,instructions] of options.runJudge.mock.calls) {
    expect(instructions).toContain('/tmp/poteto-qa-case');
    expect(instructions).toContain('/workspace');
    expect(instructions).toContain('process.cwd()');
    expect(instructions).toContain('禁止用相对导入加载仓库文件');
  }
});
it('作者和复核者都收到登记所需的双版本业务结果约束',async()=>{
  const {pin,options}=fixture();
  await authorMissingCases(pin,options);
  expect(options.runJudge.mock.calls).toHaveLength(2);
  for (const [,instructions] of options.runJudge.mock.calls) {
    expect(instructions).toContain('基线因目标业务断言失败退出 1');
    expect(instructions).toContain('候选成功退出 0');
    expect(instructions).toContain('单测旧路径导致两版都成功不满足要求');
    expect(instructions).toContain('不得借用无关功能制造失败');
  }
});
it.runIf(process.env.POTETO_REAL_CASE_AUTHOR === '1')('原生无工具 Codex 独立会话复核后在隔离目录登记',async()=>{
  const {pin,options,root}=fixture();
  const session=createReadOnlyQaSession({actor:'fixture:independent-qa',codexBin:process.env.QA_TEST_CODEX_BIN,
    codexAuth:{mode:'subscription',home:process.env.QA_TEST_AUTH_HOME},model:process.env.QA_TEST_MODEL,
    scratchRoot:root,timeoutMs:120000});
  const threads=[],feedback=[],roles=[];
  options.ledger.readGitHub=async()=>[{filename:'config.json',
    patch:'@@ -1 +1 @@\n-{"state":"draft"}\n+{"state":"ready"}'}];
  options.recordFeedback=(_,event)=>feedback.push(event);
  options.runJudge=async(prompt,instructions,format)=>{
    const input=JSON.parse(prompt);
    roles.push(format ?? (input.instruction && !input.feedback ? 'rewrite' : 'author'));
    const turn=await session(prompt,instructions,format);
    threads.push(JSON.parse(turn.stdout.trim().split('\n')[0]).thread_id);
    return turn;
  };
  const result=await authorMissingCases(pin,options);
  expect(roles).toEqual(['author',...(roles[1]==='rewrite'?['rewrite']:[]),'case-review',
    ...(feedback.length?['author','case-material','case-review']:[])]);
  expect(new Set(threads).size).toBe(threads.length);
  if (feedback.length) expect(feedback).toMatchObject([{round:0,kind:'repairable'},{round:1,kind:'approved'}]);
  expect(result).toMatchObject({status:'registered',head:pin.head,author_task_id:pin.author_task_id});
},260000);

function replaceAssessment(response, assessment) {
  const lines=response.stdout.split('\n').map(line=>JSON.parse(line));
  lines.find(row=>row.type==='item.completed').item.text=JSON.stringify(assessment);
  return {...response, stdout:lines.map(row=>JSON.stringify(row)).join('\n')};
}
const draftResponse=(response,proposals)=>replaceAssessment(response,{proposals});
it.each([
  ['修正通过',0,2],['仍旧无效',92,2],['初稿已用预算',92,1],['证据不足',85,1],
  ['核差失败',88,2],['整组拒绝',88,2],['复核无效',87,2],
])('单项修订格式纠错 %s',async(mode,code,count)=>{
  const firstCriterion='隔离 PostgreSQL 的业务行为';
  const {pin,options,criterion,registry,keyFor}=fixture({headed:true,firstCriterion});
  const old={criterion:firstCriterion,assertion:{kind:'node_behavior',profile:'postgres-1g',
    source:"require('node:assert/strict').equal(require(process.cwd()+'/config.json').enabled,false)"}};
  const fixed={criterion:firstCriterion,assertion:{...old.assertion,source:old.assertion.source.replace('false','true')}};
  const other={criterion,assertion:{kind:'json_scalar',path:'config.json',pointer:['state'],equals:'ready'}};
  const judge=options.runJudge, feedback=[], repairs=[], reviews=[], comparisons=[];
  options.recordFeedback=(_,event)=>feedback.push(event);
  options.runJudge=async(prompt,instructions,role)=>{
    const input=JSON.parse(prompt);
    const response=await judge(prompt,instructions,role);
    if(role==='case-review'){
      reviews.push(input);
      if(reviews.length===1) return replaceAssessment(response,{approved:false,proposals_sha256:input.proposals_sha256,
        feedback:{kind:'repairable',reason:'missing_observation',...input.targets[0]}});
      return replaceAssessment(response,{approved:mode!=='整组拒绝',feedback:null,
        proposals_sha256:mode==='复核无效'?'wrong':input.proposals_sha256});
    }
    if(role==='case-material'){
      comparisons.push(input);
      const {criterion_sha256,previous_proposal_sha256,proposal_sha256,reason}=input;
      return replaceAssessment(response,{material_change:mode!=='核差失败',criterion_sha256,previous_proposal_sha256,proposal_sha256,reason});
    }
    if(!input.previous_proposals) return draftResponse(response,mode==='初稿已用预算' && judge.mock.calls.length===1 ? [old] : [old,other]);
    repairs.push(input);
    if(mode==='证据不足') return draftResponse(response,[]);
    return draftResponse(response,repairs.length===1 || mode==='仍旧无效' ? [{...fixed,extra:true}] : [fixed]);
  };
  const result=authorMissingCases(pin,options);
  if(code) await expect(result).rejects.toMatchObject({authorExitCode:code});
  else {
    await expect(result).resolves.toMatchObject({status:'registered'});
    expect(registry.read({...keyFor(),criterion:firstCriterion}).case.runtime.profile).toBe('postgres-1g');
    expect(registry.read(keyFor()).case.runtime).toBeUndefined();
  }
  expect(repairs).toHaveLength(count);
  for(const input of repairs) {
    expect(input).toMatchObject({missing:[firstCriterion],previous_proposals:[old],postgres_runtime:{profile:'postgres-1g'},
      feedback:{...reviews[0].targets[0],reason:'missing_observation',kind:'repairable'}});
  }
  expect(comparisons).toHaveLength([85,92].includes(code)?0:1);
  expect(reviews).toHaveLength([85,92].includes(code)||mode==='核差失败'?1:2);
  if(reviews.length===2) expect(reviews[1].proposals).toEqual([fixed,other]);
  expect(feedback.map(item=>item.kind)).toEqual(code?['repairable']:['repairable','approved']);
  expect(options.register).toHaveBeenCalledTimes(code?0:1);
});
it.each(['corrected','again','reused','transport'])('初稿纠错只允许修复已验证会话的非 JSON 正文 %s',async mode=>{
  const {pin,options}=fixture({headed:true});
  const judge=options.runJudge;
  let firstId;
  options.runJudge=async (...args)=>{
    const response=await judge(...args);
    const rows=response.stdout.split('\n').map(line=>JSON.parse(line));
    if(judge.mock.calls.length===1){
      firstId=rows[0].thread_id;
      if(mode==='transport') rows.pop();
    } else if(mode==='reused') rows[0].thread_id=firstId;
    if(judge.mock.calls.length===1 || mode==='again') rows.find(row=>row.item?.type==='agent_message').item.text='{"proposals":[';
    return {...response,stdout:rows.map(row=>JSON.stringify(row)).join('\n')};
  };
  const result=authorMissingCases(pin,options);
  if(mode==='corrected') await expect(result).resolves.toMatchObject({status:'registered'});
  else await expect(result).rejects.toMatchObject({authorExitCode:mode==='reused'?87:84});
  expect(judge).toHaveBeenCalledTimes({corrected:3,again:2,reused:2,transport:1}[mode]);
  expect(options.register).toHaveBeenCalledTimes(mode==='corrected'?1:0);
});
it.each([85,92])('初稿纠错 %i，重写后由独立线程复核，真实回放再登记', async code=>{
  const {pin,options,criterion}=fixture();
  const judge=options.runJudge;
  const turns=[];
  options.runJudge=async (...args)=>{
    const response=await judge(...args);
    turns.push(JSON.parse(response.stdout.split('\n')[0]).thread_id);
    return turns.length===1 ? draftResponse(response,code===85 ? [] : [{criterion,assertion:null}]) : response;
  };
  await expect(authorMissingCases(pin,options)).resolves.toMatchObject({status:'registered'});
  expect(judge).toHaveBeenCalledTimes(3);
  const [initial,rewrite,review]=judge.mock.calls.map(([s])=>JSON.parse(s));
  expect(rewrite.missing).toEqual(initial.missing);
  expect(rewrite.criteria).toEqual(initial.criteria);
  expect(review.proposals.map(p=>p.criterion)).toEqual(initial.missing);
  expect(options.register).toHaveBeenCalledTimes(1);
  const body=JSON.parse(Buffer.from(options.register.mock.calls[0][0].body,'base64url'));
  expect(body).toMatchObject({author_thread_id:turns[1],review_thread_id:turns[2]});
});
it.each([85,92])('初稿纠错 %i，第二次仍错停止，不复核不登记', async code=>{
  const {pin,options,criterion}=fixture();
  const judge=options.runJudge;
  options.runJudge=async (...args)=>draftResponse(await judge(...args),code===85 ? [] : [{criterion,assertion:null}]);
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:code});
  expect(judge).toHaveBeenCalledTimes(2);
  expect(options.register).not.toHaveBeenCalled();
});
it.each([['换头',81],['复核拒绝',88],['双绿',90]])('初稿纠错后遇到%s仍拒绝入库',async (problem,code)=>{
  const {pin,options,root,pull}=fixture({headed:true});
  const judge=options.runJudge;
  if(problem==='双绿') fs.writeFileSync(path.join(root,pin.base,'config.json'),JSON.stringify({state:'ready'}));
  options.runJudge=async (...args)=>{
    const response=await judge(...args);
    if(judge.mock.calls.length===1) return draftResponse(response,[]);
    if(judge.mock.calls.length===2 && problem==='换头') pull.head=pin.base;
    if(args[2]==='case-review' && problem==='复核拒绝'){
      return replaceAssessment(response,{approved:false,proposals_sha256:JSON.parse(args[0]).proposals_sha256,feedback:null});
    }
    return response;
  };
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:code});
  expect(judge).toHaveBeenCalledTimes(code===81?2:3);
  expect(options.register).toHaveBeenCalledTimes(code===90?1:0);
  expect(fs.readdirSync(path.join(root,'registry'))).toEqual([]);
});
it('初稿纠错不能重用首次作者线程', async()=>{
  const {pin,options}=fixture();
  const judge=options.runJudge;
  let original;
  options.runJudge=async (...args)=>{
    if (original) return {...original,stdin_sha256:hashInput(args[0])};
    original=await judge(...args);
    return draftResponse(original,[]);
  };
  function hashInput(input){return createHash('sha256').update(input).digest('hex');}
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:87});
  expect(options.register).not.toHaveBeenCalled();
});

it('相关测试直接导入的变更模块进入八份源码预算，不扩展到变更外或敏感文件',async()=>{
  const {pin,options,pull}=fixture();
  const example='scripts/__tests__/config.node.mjs',entry='src/workflow/contracts.js';
  const code="import {parse} from '../../src/workflow/contracts.js';\nimport secret from '../../src/secret.js';\nimport other from '../../unlisted.js';";
  const paths=[...Array.from({length:9},(_,i)=>'src/config-'+i+'.js'),example,entry,'src/secret.js'];
  pull.changed_files=paths.length;
  const bodies=paths.map(path=>{
    const bytes=Buffer.from(path===example?code:'export const parse = x => x');
    const sha=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    return {type:'file',path,sha,encoding:'base64',size:bytes.length,content:bytes.toString('base64')};
  });
  const reads=[];
  options.ledger.readGitHub=async url=>{
    if(url.includes('/files?'))return bodies.map(({path,sha})=>({filename:path,status:'added',sha,
      patch:path===example?code.split('\n').map(line=>'+'+line).join('\n'):'+config'}));
    reads.push(url);
    return bodies.find(b=>url.endsWith('/contents/'+b.path+'?ref='+pin.head));
  };
  await authorMissingCases(pin,options);
  const {changes}=JSON.parse(options.runJudge.mock.calls[0][0]);
  expect(changes.find(c=>c.path===entry)?.source).toContain('export const parse');
  expect(reads.length).toBeLessThanOrEqual(8);
  expect(reads.join(' ')).not.toMatch(/secret|unlisted/);
});
it('分页后的核心源码进入作者上下文，即使它排在三十个文档之后',async()=>{
  const {pin,options,pull}=fixture();
  const docs=Array.from({length:100},(_,i)=>({filename:`docs/${i}.md`,patch:'documentation'}));
  const source={filename:'packages/brain/src/notion-push-sync.js',patch:'critical observable runner behavior'};
  pull.changed_files=101;
  const requests=[];
  options.ledger.readGitHub=async path=>{
    requests.push(path);
    return path.includes('page=2') ? [source] : docs;
  };
  await authorMissingCases(pin,options);
  const input=JSON.parse(options.runJudge.mock.calls[0][0]);
  expect(input.changes).toContainEqual(expect.objectContaining({path:source.filename,patch:source.patch}));
  expect(requests.length).toBeGreaterThan(1);
});

it.each(['short','duplicate','unreadable','sensitive','oversized','moved'])('上下文 %s 时拒绝调用模型和登记',async problem=>{
  const {pin,options,pull}=fixture();
  pull.changed_files=problem==='oversized'?1001:2;
  options.ledger.readGitHub=async()=>{
    if (problem==='moved') pull.head='f'.repeat(40);
    const good={filename:'src/runner.js',patch:'change'};
    return problem==='short'?[good]:problem==='duplicate'?[good,good]:problem==='unreadable'?[good,{filename:'src/a.js'}]
      :problem==='sensitive'?[good,{filename:'.env.production',patch:'secret'}]:[good,{filename:'src/a.js',patch:'change'}];
  };
  await expect(authorMissingCases(pin,options)).rejects.toThrow();
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('较长补丁和耗尽预算的文件显式标记截断，源码优先于文档',async()=>{
  const {pin,options,pull}=fixture();
  pull.changed_files=21;
  options.ledger.readGitHub=async()=>[
    ...Array.from({length:20},(_,i)=>({filename:`docs/${i}.md`,patch:'x'.repeat(20000)})),
    {filename:'src/runner.js',patch:'critical '+ '字'.repeat(6000)}
  ];
  await authorMissingCases(pin,options);
  const {changes}=JSON.parse(options.runJudge.mock.calls[0][0]);
  expect(changes[0]).toMatchObject({path:'src/runner.js',truncated:true});
  expect(changes[0].patch).toContain('critical');
  expect(changes.at(-1)).toMatchObject({patch:'',truncated:true});
});

it('多字节补丁在单文件及总预算边界保持完整字符并按输出字节计数',async()=>{
  const {pin,options,pull}=fixture();
  const files=[{filename:'src/first.js',patch:'a'.repeat(16383)+'😀'}];
  files.push(...Array.from({length:14},(_,i)=>({filename:`src/${i}.js`,patch:'x'.repeat(16384)})));
  files.push({filename:'src/fill.js',patch:'x'.repeat(10240)});
  files.push({filename:'src/last.js',patch:'字tail'});
  pull.changed_files=files.length;
  options.ledger.readGitHub=async()=>files;
  await authorMissingCases(pin,options);
  const {changes}=JSON.parse(options.runJudge.mock.calls[0][0]);
  expect(changes[0].patch).toBe('a'.repeat(16383));
  expect(changes[0].truncated).toBe(true);
  expect(changes.at(-1)).toMatchObject({patch:'',truncated:true});
  expect(changes.every(c=>!c.patch.includes('\uFFFD') && Buffer.byteLength(c.patch)<=16384)).toBe(true);
  expect(changes.reduce((n,c)=>n+Buffer.byteLength(c.patch),0)).toBeLessThanOrEqual(256000);
});

it.each([
  {filename:'src/safe.js',previous_filename:'.env.production',patch:'secret'},
  {filename:'private/server.key',previous_filename:'src/safe.js',patch:'secret'},
  {filename:'src/safe.js',previous_filename:'../private.key',patch:'secret'},
])('拒绝重命名前或重命名后的敏感或无效路径 %#',async file=>{
  const {pin,options}=fixture();
  options.ledger.readGitHub=async()=>[file];
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:82});
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('安全路径之间的重命名且带补丁时正常提供上下文',async()=>{
  const {pin,options}=fixture();
  options.ledger.readGitHub=async()=>[{filename:'src/new.js',previous_filename:'src/old.js',status:'renamed',patch:'change'}];
  await authorMissingCases(pin,options);
  expect(JSON.parse(options.runJudge.mock.calls[0][0]).changes).toEqual([
    {path:'src/new.js',patch:'change',truncated:false}
  ]);
});

it.each([
  {filename:'assets/photo.png',status:'modified'},
  {filename:'src/new.js',previous_filename:'src/old.js',status:'renamed'},
])('二进制或纯重命名缺少补丁时保持拒绝 %#',async file=>{
  const {pin,options}=fixture();
  options.ledger.readGitHub=async()=>[file];
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:82});
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('空补丁不可视为已读取，拒绝调用作者和登记',async()=>{
  const {pin,options}=fixture();
  options.ledger.readGitHub=async()=>[{filename:'src/runner.js',status:'modified',patch:''}];
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:82});
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('账本拒绝跨域地址和超限响应，认证信息只发送到固定 GitHub 主机',async()=>{
  const fetchFn=vi.fn(async()=>new Response('x'.repeat(4*1024*1024+1)));
  const ledger=createPotetoQaLedger({brainUrl:'http://localhost:5221',brainToken:'test',githubToken:'test',fetchFn});
  for (const url of ['https://example.com/steal','//example.com/steal','/\\example.com/steal',
    'repos/\\example.com/steal','https://user:pass@api.github.com/repos/a/b','user'])
    await expect(ledger.readGitHub(url)).rejects.toThrow();
  expect(fetchFn).not.toHaveBeenCalled();
  await expect(ledger.readGitHub('/repos/a/b/pulls/1/files?per_page=100&page=1')).rejects.toThrow();
  expect(fetchFn.mock.calls[0][0].origin).toBe('https://api.github.com');
  await expect(ledger.readGitHub('repos/a/b/pulls/1')).rejects.toThrow();
  expect(fetchFn.mock.calls[1][0].origin).toBe('https://api.github.com');
});

it('账本不跟随携带认证信息的重定向', async()=>{
  const fetchFn=vi.fn(async()=>new Response(null,{status:302,headers:{location:'https://example.com/steal'}}));
  const ledger=createPotetoQaLedger({brainUrl:'http://localhost:5221',brainToken:'test',githubToken:'test',fetchFn});
  await expect(ledger.readGitHub('repos/a/b/pulls/1')).rejects.toThrow();
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
});

it.each([
  {patch:'  \n'},
  {patch:'@@ -1 +1 @@\n-old\n+new\0'},
  {patch:'@@ -1 +1,2 @@\n-old\n+new',additions:2,deletions:1,changes:3},
  {patch:'@@ -1 +1 @@\n-old\n+new',additions:1,deletions:1,changes:3},
  {patch:'@@ -1 +1 @@\n-old\n+new',additions:1,changes:2},
])('非空但不完整或不可读取的补丁在作者和登记前拒绝 %#',async item=>{
  const {pin,options}=fixture();
  options.ledger.readGitHub=async()=>[{filename:'src/entry.txt',...item}];
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:82});
  expect(options.runJudge).not.toHaveBeenCalled();
  expect(options.register).not.toHaveBeenCalled();
});

it('GitHub 计数完整的补丁可读，行首相同符号按内容计数',async()=>{
  const {pin,options}=fixture();
  const patch='@@ -1 +1 @@\n---old\n+++new\n\\ No newline at end of file';
  options.ledger.readGitHub=async()=>[{filename:'src/entry.txt',patch,additions:1,deletions:1,changes:2}];
  await authorMissingCases(pin,options);
  expect(JSON.parse(options.runJudge.mock.calls[0][0]).changes[0].patch).toBe(patch);
});
}
