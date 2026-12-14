import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { it } from 'vitest';
import { authorMissingCases } from './poteto-qa-author.mjs';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';
import author from './qa-author-contract.cjs';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import { readToonflowMergedRevision } from '../../src/lib/central-toonflow-merge.js';

const lateSource='export const state = "ready";\nexport function readState() { return state; }\n';
function fixture(mode, body=lateSource) {
 const lateBytes=Buffer.from(body);
 const lateSha=createHash('sha1').update(`blob ${lateBytes.length}\0`).update(lateBytes).digest('hex');
 const id=randomUUID(), dev=randomUUID(), repo='perfectuser21/zenithjoy-skills', base='b'.repeat(40);
 const result=codingStageReceipt(id), candidate=result.ship_candidate, criterion=mode==='late-source'?'Notion Workflow 可读取状态':'配置的 state 为 ready';
 candidate.repo=repo; candidate.pr_url=`https://github.com/${repo}/pull/${candidate.pr_number}`;
 result.coding_pathway_stage_verification.pr_url=candidate.pr_url;
 result.coding_pathway_stage_verification.evidence[0].criterion=criterion;
 result.coding_pathway_selection.acceptance[0]=criterion;
 const task={id,task_type:'codex_dev',status:'in_progress',executor_kind:'external-worker',claimed_by:candidate.actor,result,
 payload:{registered_coding:true,work_kind:'coding_mutation',base_repo:repo,repo:'zenithjoy-skills',base_sha:base,base_ref:'refs/heads/main',mode:'headless',current_run_id:dev}};
 result.coding_pathway_qa_failure={code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,repo,pr:candidate.pr_number,base,head:candidate.head_sha,development_run_id:dev,run_id:randomUUID(),criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)};
 const binding=author.authorBinding(task);
 const child={id:binding.author_task_id,parent_task_id:id,status:'in_progress',executor_kind:'external-worker',task_type:'codex_test_gen',claimed_by:author.OWNER,payload:{registered_qa_author:binding}};
 const pull={repo,pr:binding.pr,base,head:binding.head,changed_files:101,state:'OPEN',merged:false,base_ref:'refs/heads/main'};
 const {criteria,...wire}=binding;
 const pin={...wire,phase:'case-author',run_id:author.authorRunId(task,binding,0)};
 const files=[...Array.from({length:100},(_,i)=>({filename:`docs/${i}.md`,patch:'doc'})),{filename:'src/late.js',patch:'export const state = "ready";'}];
 if(mode==='crowded'){
   files.length=pull.changed_files=60;
   for(let i=0;i<32;i++) files[i]={filename:'src/'+i+'.js',patch:'x'.repeat(16000)};
   files[32]={filename:'tests/state.integration.test.js',status:'modified',sha:lateSha,
     patch:'x'.repeat(6000)+'\n+assert.equal(state, "ready");'};
 }
 if(mode==='dense') for(let i=0;i<100;i++) files[i]={filename:'src/'+i+'.js',patch:'改'.repeat(6000)};
 if(mode==='budget'||mode==='late-source'){
   for(let i=0;i<11;i++) files[i]={filename:i===10?'src/sample.test.js':i===0?'src/secrets.js':'src/'+i+'.js',
     patch:'x'.repeat(20000),status:'modified',sha:lateSha};
 }
 if(mode==='late-source'){
   files[10].filename='tests/notion.test.js';
   files[9].filename='tests/workflow.test.js';
   files[11]={...files[10],filename:'src/product/notion-workflow.test.js'};
   for(let i=1;i<=6;i++) files[i].patch='+runNotionWorkflow()';
   files[8].filename='scripts/ci/basic-workflow.test.js';
   files[12]={...files[10],filename:'src/product/dispatch.integration.test.js',patch:'+dispatchNotionWorkflow()'};
 }
 if(mode==='late-source') files[100]={filename:'src/notion-dispatch.js',status:'modified',sha:lateSha,patch:'更新状态'};
 const withSource=['source','wrong-sha','unreadable','wrong-bytes'].includes(mode);
 if(body!==lateSource) files[100].patch='@@ -20000,1 +20000,1 @@\n-old\n+new';
 if(withSource) Object.assign(files.at(-1),{status:'modified',sha:lateSha});
 const sourcePath=`/repos/${repo}/contents/src/late.js?ref=${binding.head}`;
 const requests=[], prompts=[], sourceRequests=[]; let registrations=0;
 const real=createPotetoQaLedger({brainUrl:'http://unused.invalid',brainToken:'fixture',githubToken:'fixture',fetchFn:async (url,opts)=>{
   requests.push(url.pathname+url.search);
   if(url.pathname.includes('/contents/')){
     sourceRequests.push([opts.method,url.pathname+url.search]);
     if(mode==='unreadable') return Response.json({message:'Not Found'},{status:404});
     const bytes=mode==='wrong-bytes'?Buffer.from(lateSource.replace('ready','draft')):lateBytes;
     return Response.json({type:'file',encoding:'base64',path:(mode==='budget'||mode==='late-source'||mode==='crowded')?url.pathname.split('/contents/')[1]:'src/late.js',sha:mode==='wrong-sha'?'0'.repeat(40):lateSha,
       size:bytes.length,content:bytes.toString('base64')});
   }
   const page=Number(url.searchParams.get('page')||1), per=Number(url.searchParams.get('per_page')||30);
   if(mode==='drift') pull.head='f'.repeat(40);
   const batch=mode==='drop' && page===2 ? [] : files.slice((page-1)*per,page*per);
   if(page===2 && mode==='invalid-utf8') {
     const bytes=Buffer.from(JSON.stringify(batch));
     bytes[bytes.indexOf('ready')]=0xff;
     return new Response(bytes);
   }
   if(page===2 && mode==='over-limit') return new Response(' '.repeat(4*1024*1024)+JSON.stringify(batch));
   if(page===2 && mode==='partial-json') return new Response(JSON.stringify(batch).slice(0,-1));
   return Response.json(batch);
 }});
 const ledger={readTask:async key=>structuredClone(key===id?task:child),readPullRequest:async()=>structuredClone(pull),readGitHub:real.readGitHub};
 const options={ledger,reviewKey:{asymmetricKeyType:'ed25519'},afterMerge:criteria.slice(1),readCase:()=>null,lookupRepo:()=>({repo,image:'sha256:'+'c'.repeat(64)}),
 runJudge:async prompt=>{prompts.push(JSON.parse(prompt)); throw Error('fixture_model_stop');},register:async()=>{registrations++; throw Error('unexpected_registration');}};
 return {pin,options,requests,prompts,sourcePath,sourceRequests,get registrations(){return registrations;}};
}
async function execute(f) { try { await authorMissingCases(f.pin,f.options); return 'returned'; } catch(e) { return e.message; } }
it('单页大量变更时保留判据相关的集成测试断言并遵守总预算',async()=>{
 const f=fixture('crowded');
 assert.equal(await execute(f),'fixture_model_stop');
 const changes=f.prompts[0].changes;
 assert.equal(changes.length,60);
 assert(changes.find(c=>c.path==='tests/state.integration.test.js').patch.includes('assert.equal(state, "ready")'));
 assert(changes.reduce((n,c)=>n+Buffer.byteLength(c.patch)+Buffer.byteLength(c.source??''),0)<=256000);
 assert.equal(f.registrations,0);
});

it('首页大补丁不能挤掉第二页代码，截断保持 UTF-8 和总预算',async()=>{
 const f=fixture('dense');
 assert.equal(await execute(f),'fixture_model_stop');
 const changes=f.prompts[0].changes;
 assert.equal(changes.length,101);
 assert(changes.find(c=>c.path==='src/late.js').patch.includes('state = "ready"'));
 assert(changes.every(c=>!c.patch.includes('�') && (c.patch.length || c.truncated)));
 assert(changes.reduce((n,c)=>n+Buffer.byteLength(c.patch),0)<=256000);
 assert.equal(f.registrations,0);
});
it('101 文件跨页，作者收到第 101 个源码补丁',async()=>{
 const f=fixture('normal'); const reason=await execute(f);
 assert.equal(reason,'fixture_model_stop');
 assert(f.prompts[0].changes.some(c=>c.path==='src/late.js' && c.patch.includes('state = "ready"')),'作者上下文缺少后置源码');
 assert(f.requests.some(x=>new URL(x,'https://x').searchParams.get('page')==='2'),'未读取第二页');
 assert.equal(f.registrations,0);
});
it('第 101 个文件按固定候选读取完整源码，作者看到补丁之外的业务入口',async()=>{
 const f=fixture('source');
 assert.equal(await execute(f),'fixture_model_stop');
 const change=f.prompts[0].changes.find(c=>c.path==='src/late.js');
 assert.doesNotMatch(change.patch,/readState/);
 assert.equal(change.source,lateSource);
 assert.deepEqual(f.sourceRequests,[['GET',f.sourcePath]]);
 assert.equal(f.registrations,0);
});
it.each(['wrong-sha','wrong-bytes','unreadable'])('第 101 个文件源码校验失败时不调用模型或登记（%s）',async mode=>{
 const f=fixture(mode);
 const reason=await execute(f);
 assert.equal(f.prompts.length,0);
 assert.equal(f.registrations,0);
 assert.deepEqual(f.sourceRequests,[['GET',f.sourcePath]]);
 assert.match(reason,/changes_unavailable|context_unavailable/);
});
it('第二页丢失时不调用作者或登记',async()=>{
 const f=fixture('drop'); const reason=await execute(f);
 assert.match(reason,/changes_unavailable|context_unavailable/); assert.equal(f.prompts.length,0); assert.equal(f.registrations,0);
});
it('读取文件期间候选身份漂移时不调用作者或登记',async()=>{
 const f=fixture('drift'); const reason=await execute(f);
 assert.match(reason,/identity/); assert.equal(f.prompts.length,0); assert.equal(f.registrations,0);
});
it('Toonflow 相对路径经真实账本读回合并提交',async()=>{
 const repo='perfectuser21/zenithjoy-toonflow', pr=121, base='b'.repeat(40), head='a'.repeat(40), sha='c'.repeat(40), tree='d'.repeat(40), branch='cp-test';
 const rep={id:1454083484,full_name:repo,default_branch:'master'};
 const pull={number:pr,html_url:`https://github.com/${repo}/pull/${pr}`,draft:false,state:'closed',merged:true,merged_at:'2026-12-05T00:30:00Z',merge_commit_sha:sha,head:{repo:rep,ref:branch,sha:head},base:{repo:rep,ref:'master',sha:base}};
 const commit={sha,tree:{sha:tree},parents:[{sha:base}]}, requests=[];
 const ledger=createPotetoQaLedger({brainUrl:'http://unused.invalid',brainToken:'fixture',githubToken:'fixture',fetchFn:async (url,opts)=>{ requests.push([url.href,opts.redirect]); return Response.json(url.pathname.endsWith(`/pulls/${pr}`)?pull:commit); }});
 assert.deepEqual(await readToonflowMergedRevision({repo,pr,base,head},branch,ledger.readGitHub,sha),{merge_sha:sha,merge_tree:tree});
 assert.deepEqual(requests,[[`https://api.github.com/repos/${repo}/pulls/${pr}`,'error'],[`https://api.github.com/repos/${repo}/git/commits/${sha}`,'error']]);
});

it('按总预算限制补丁和源码，保留测试入口，不读取敏感源码',async()=>{
 const f=fixture('budget');
 assert.equal(await execute(f),'fixture_model_stop');
 const changes=f.prompts[0].changes;
 assert.equal(f.sourceRequests.length,8);
 assert(!f.sourceRequests.some(([,url])=>url.includes('/secrets.js')));
 assert.equal(changes.find(c=>c.path==='src/sample.test.js').source,lateSource);
 assert.equal(changes.filter(c=>c.source_truncated).length,2);
 const total=changes.reduce((n,c)=>n+Buffer.byteLength(c.patch)+Buffer.byteLength(c.source??''),0);
 assert(total<=256000);
});

it('同目录前 8 个候选占满名额时仍提供后页判据相关的入口',async()=>{
 const f=fixture('late-source');
 assert.equal(await execute(f),'fixture_model_stop');
 const changes=f.prompts[0].changes;
 assert.equal(f.sourceRequests.length,8);
 assert.equal(changes.find(c=>c.path==='src/notion-dispatch.js').source,lateSource);
 assert.equal(changes.find(c=>c.path==='src/product/notion-workflow.test.js').source,lateSource);
});

it('优先读取补丁中涉及多个判据词的业务测试，避免无关同名 CI 测试挤占名额',async()=>{
 const f=fixture('late-source');
 assert.equal(await execute(f),'fixture_model_stop');
 const selected=f.prompts[0].changes.filter(c=>c.source).map(c=>c.path);
 assert(selected.includes('src/product/dispatch.integration.test.js'));
 assert(!selected.includes('scripts/ci/basic-workflow.test.js'));
});
it('超长源码保留导入和后段变更附近的实际入口，截断不切断多字节字符',async()=>{
 const body='// imports\n'+'字😀\n'.repeat(19997)+'function dispatch() {\nnew\n}\n';
 const f=fixture('source',body);
 assert.equal(await execute(f),'fixture_model_stop');
 const c=f.prompts[0].changes.find(c=>c.path==='src/late.js');
 assert(c.source_truncated && Buffer.byteLength(c.source)<=48*1024);
 assert.match(c.source,/imports/);
 assert.match(c.source,/function dispatch/);
 assert(!c.source.includes('�'));
});

it('前几个大文件不会耗尽后续源码预算，八个位置均保留业务证据',async()=>{
 const f=fixture('late-source','字😀'.repeat(10000));
 assert.equal(await execute(f),'fixture_model_stop');
 const selected=f.prompts[0].changes.filter(c=>c.source);
 assert.equal(selected.length,8);
 assert(selected.every(c=>c.source_truncated && !c.source.includes('�')));
 assert(selected.reduce((n,c)=>n+Buffer.byteLength(c.source),0)<=128*1024);
});

it.each(['invalid-utf8','over-limit','partial-json'])('真实账本遇到后页 %s 时必须在模型和登记之前报错',async mode=>{
 const f=fixture(mode);
 assert.equal(await execute(f),'poteto_qa_case_author_context_unavailable');
 assert.equal(f.requests.length,2);
 assert.equal(f.prompts.length,0);
 assert.equal(f.registrations,0);
});
