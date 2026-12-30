import {test,expect} from 'vitest';
import crypto from 'node:crypto';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import http from 'node:http';
import {attachManagedReview} from '../../coding-workflow/lib/codex-auth.mjs';
const task='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',run='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',epoch='2026-12-27 12:34:56.123456+00',head='a'.repeat(40),main='b'.repeat(40),repo='perfectuser21/cecelia',url=`https://github.com/${repo}/pull/42`,criterion='真实独立验收';
const sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x,hash=x=>crypto.createHash('sha256').update(JSON.stringify(sorted(x))).digest('hex');
async function fixture(kind,{model='gpt-6.1-terra',effort='medium',permitModel=model,permitEffort=effort,service_tier,expectedSelection}={}){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'review-')),dir=path.join(root,task,run),turn=path.join(dir,'.shipping-turn.test');fs.mkdirSync(turn,{recursive:true,mode:0o700});
 const report=Buffer.from('operator verified report'),digest=crypto.createHash('sha256').update(report).digest('hex'),reportPath=path.join(dir,`.managed-pr-review-${digest}.txt`);if(kind==='symlink'){const target=path.join(dir,'target');fs.writeFileSync(target,report,{mode:0o400});fs.symlinkSync(target,reportPath);}else fs.writeFileSync(reportPath,kind==='bad report'?'tampered':report,{mode:0o400});
 let candidate={task_id:task,current_run_id:run,actor:'worker',repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,pr_state:'OPEN',merged:false,recorded_at:'old',facts:['original'],evidence:[],dod_evidence:{}};let writes=0,completionReads=0;
 const reuse=kind.startsWith('reuse');if(reuse){candidate.evidence=[{path:reportPath,sha256:digest,command:'native subagent review',result:'PASS',verifier:'independent',head_sha:head,base_sha:main}];candidate.dod_evidence={[criterion]:digest};}
 const trusted={repo,branch:'cp-test',pr_number:42,pr_url:url,claim_epoch:epoch},request={action:'request_attach_review',task_id:task,run_id:run,repo,pr:42,head,base:main},output=path.join(turn,'final.json');fs.writeFileSync(output,kind==='duplicate'?JSON.stringify(request).replace('{','{"action":"other",'):JSON.stringify(request));
 const cap=()=>({schema_version:'managed-candidate-patch/v1',task_id:task,run_id:run,claimed_by:'worker',claim_epoch:epoch,candidate:{repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,main_sha:main,pr_base_sha:kind==='stale base'?'d'.repeat(40):main,candidate_sha256:hash(candidate)}});
 const permit={schema_version:'managed-pr-review-permit/v1',permit_id:'cccccccc-cccc-cccc-cccc-cccccccccccc',task_id:task,run_id:run,claimed_by:'worker',claim_epoch:epoch,repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,main_sha:main,old_candidate_sha256:hash(candidate),report_sha256:digest,verifier:'independent',thread_id:'dddddddd-dddd-dddd-dddd-dddddddddddd',parent_thread_id:'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',depth:1,agent_path:'/root/review',model:permitModel,effort:permitEffort,turn_context_sha256:'c'.repeat(64),criteria:[criterion],verdict:'PASS',expires_at:new Date(Date.now()+600000).toISOString()};
 if(kind.startsWith('tier-')){
   const {thread_id,parent_thread_id,depth,agent_path}=permit;
   const folder=path.join(root,'sessions/2026/11/30');
   fs.mkdirSync(folder,{recursive:true});
   const file=path.join(folder,'rollout-2026-11-30T01-02-03-'+thread_id+'.jsonl');
   const line=(type,payload)=>JSON.stringify({type,payload})+'\n';
   const digestLine=x=>crypto.createHash('sha256').update(x).digest('hex');
   const meta=line('session_meta',{id:thread_id,source:{subagent:{thread_spawn:{parent_thread_id,depth,agent_path}}}});
   const turn=line('turn_context',{model,effort,turn_id:'last'});
   const settings=(tier)=>line('event_msg',{type:'thread_settings_applied',thread_id,thread_settings:{model,reasoning_effort:effort,service_tier:tier}});
   const first=settings(service_tier?'priority':'default');
   permit.turn_context_sha256=digestLine(turn);
   if(service_tier)Object.assign(permit,{service_tier,thread_settings_sha256:digestLine(first)});
   const extra={'tier-mixed':settings('default'),'tier-upgrade':settings('priority'),'tier-turn':line('turn_context',{model,effort:'medium'})};
   if(kind==='tier-stripped'){delete permit.service_tier;delete permit.thread_settings_sha256;}
   if(kind==='tier-forged')permit.thread_settings_sha256='f'.repeat(64);
   if(kind!=='tier-absent')fs.writeFileSync(file,meta+turn+(kind==='tier-missing'?'':first)+(extra[kind]??''),{mode:0o600});
   if(kind==='tier-fast')fs.chmodSync(file,0o644);
   if(kind==='tier-writable')fs.chmodSync(file,0o664);
   if(kind==='tier-unsafe-dir')fs.chmodSync(folder,0o777);
   if(kind==='tier-duplicate')fs.copyFileSync(file,file.replace('01-02-03','01-02-04'));
 }
 if(kind==='bad epoch')permit.claim_epoch='wrong';
 const completion={schema_version:'managed-pr-review-completed/v1',task_id:task,run_id:run,claimed_by:'worker',claim_epoch:epoch,repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,main_sha:main,candidate_sha256:hash(candidate),permit_id:permit.permit_id,report_sha256:digest};if(kind==='reuse wrong run')completion.run_id='cccccccc-cccc-cccc-cccc-cccccccccccc';if(kind==='reuse wrong epoch')completion.claim_epoch='wrong';if(kind==='reuse wrong claimant')completion.claimed_by='other';if(kind==='reuse wrong candidate')completion.candidate_sha256='f'.repeat(64);if(kind==='reuse wrong head')completion.head_sha='c'.repeat(40);if(kind==='reuse wrong main')completion.main_sha='d'.repeat(40);if(kind==='reuse wrong sha')completion.report_sha256='f'.repeat(64);if(kind==='reuse incomplete')candidate.dod_evidence={};if(kind==='reuse duplicate evidence')candidate.evidence.push({...candidate.evidence[0]});if(['reuse incomplete','reuse duplicate evidence'].includes(kind))completion.candidate_sha256=hash(candidate);if(kind==='reuse marker symlink')fs.symlinkSync(reportPath,path.join(dir,`.managed-pr-review-reused-${hash(candidate)}`));
 const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.method==='PATCH'&&req.url==='/api/brain/tasks/'+task){let body='';req.on('data',x=>body+=x);return req.on('end',()=>{writes++;candidate=JSON.parse(body).result.ship_candidate;
   if(kind==='tamper')candidate.facts=[];
   if(kind==='drop')return req.socket.destroy();
   res.end('{}');});}if(req.url.includes('review-completion')){completionReads++;if(kind==='reuse malformed')return res.end('null');if(kind==='reuse missing endpoint'){res.writeHead(404);return res.end('{}');}if(kind==='reuse revoked'){res.writeHead(409);return res.end('{}');}if(kind==='reuse drift'&&completionReads>1)return res.end(JSON.stringify({...completion,head_sha:'f'.repeat(40)}));if(reuse)return res.end(JSON.stringify(completion));res.writeHead(204);return res.end();}if(req.url.includes('review-permit')){if(kind==='no permit'){res.writeHead(204);return res.end();}if(kind==='lost'){res.writeHead(409);return res.end('{}');}return res.end(JSON.stringify(permit));}if(req.url.includes('candidate-capability'))return res.end(JSON.stringify(cap()));res.end(JSON.stringify({id:task,status:'in_progress',claimed_by:'worker',claimed_at:'2026-12-27T00:00:00Z',payload:{current_run_id:run,
    service_tier:kind==='tier-drift'&&completionReads>0?undefined:service_tier,model:kind==='unbound model'?undefined:model,
    reasoning_effort:kind==='unbound effort'?undefined:kind==='selection drift'&&completionReads>0?'high':effort,...((kind==='stop'&&completionReads>0)||kind==='reuse stop'?{stop_requested:true}:{})},result:{ship_candidate:candidate,coding_pathway_selection:{acceptance:[criterion]}}}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let result,error,repeatedError,markerMode,pending;
 try{const args={output,root,reviewHome:kind.startsWith('tier-')?root:undefined,api:`http://127.0.0.1:${server.address().port}`,taskId:task,runId:run,owner:'worker',trusted,expectedSelection,waitBudgetMs:kind==='no permit'?200:3000,pollMs:30};result=await attachManagedReview(args);if(kind==='reuse'){try{await attachManagedReview(args);}catch(e){repeatedError=e.message;}}}catch(e){error=e.message;}finally{
 const receipt=path.join(dir,`.managed-review-request-${hash(candidate)}.json`);
 if(fs.existsSync(receipt))pending={...JSON.parse(fs.readFileSync(receipt,'utf8')),mode:fs.statSync(receipt).mode&0o777};
 const marker=path.join(dir,`.managed-pr-review-reused-${hash(candidate)}`);if(fs.existsSync(marker)&&!fs.lstatSync(marker).isSymbolicLink())markerMode=fs.statSync(marker).mode&0o777;await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});}return {result,error,writes,repeatedError,completionReads,markerMode,pending};
}
test.each(['ok','drop'])('许可、报告 SHA 和受保护候选读回后继续（%s）',async kind=>{const r=await fixture(kind);expect(r.result?.status).toBe('review_attached');expect(r.writes).toBe(1);},10000);
test.each(['no permit','lost','bad report','duplicate','bad epoch','symlink','stop','stale base'])('拒绝 %s 且不录证',async kind=>{const r=await fixture(kind);expect(r.error).toBeTruthy();expect(r.writes).toBe(0);},10000);

test('已消费完整报告只读复用一次，不再录证',async()=>{const r=await fixture('reuse');expect(r.error).toBeUndefined();expect(r.result?.status).toBe('review_attached');expect(r.repeatedError).toBeTruthy();expect(r.writes).toBe(0);expect(r.markerMode).toBe(0o600);expect(r.completionReads).toBe(4);});
test.each(['wrong run','wrong epoch','wrong claimant','wrong candidate','wrong head','wrong main','wrong sha','incomplete','duplicate evidence','marker symlink','stop','malformed','missing endpoint','revoked','drift'])('已录证明 %s 拒绝复用',async kind=>{const r=await fixture('reuse '+kind);expect(r.error).toBeTruthy();expect(r.writes).toBe(0);});

test('追加评审后读回候选被篡改时拒绝继续',async()=>{
  const r=await fixture('tamper');
  expect(r.error).toBeTruthy();
  expect(r.writes).toBe(1);
});

test.each(['medium','high','xhigh'])('受信许可与本次服务端选择一致才录证 %s',async effort=>{
 const r=await fixture('bound',{effort});
 expect(r.result?.status).toBe('review_attached');expect(r.writes).toBe(1);
});
test.each([
 ['drift before first read',{expectedSelection:{model:'gpt-6.2-sol',effort:'high'}}],
 ['different allowed model',{model:'gpt-6.2-sol',permitModel:'gpt-6.1-sol'}],
 ['unbound model',{}],['unbound effort',{}],['selection drift',{}],
 ['reuse unbound',{effort:null}],['reuse drift selection',{model:'invalid'}],
 ['different effort',{effort:'high',permitEffort:'medium'}],
 ['different model',{model:'invalid',permitModel:'gpt-6.1-terra'}],
 ['permit only model',{permitModel:'invalid'}],['permit only effort',{permitEffort:'high'}],
 ['invalid effort',{effort:'low'}],['invalid model',{model:'other'}]
])('模型绑定不可信 %s，禁止录证或复用',async(kind,selection)=>{
 const r=await fixture(kind,selection);
 expect(r.error).toBe('managed_review_unconfirmed');expect(r.writes).toBe(0);
});

test('只有已请求且未获许可时才留下当前运行待审批记录',async()=>{
 const waiting=await fixture('no permit');
 expect(waiting.pending).toEqual({task_id:task,run_id:run,candidate_sha256:expect.stringMatching(/^[a-f0-9]{64}$/),mode:0o600});
 expect(waiting.writes).toBe(0);
 for(const kind of ['reuse','lost','bad report','stop'])expect((await fixture(kind)).pending).toBeUndefined();
});

test.each(['gpt-6.1-sol','gpt-6.2-sol'])('宿主核验 %s 同模型许可和原件后录证',async model=>{
 const r=await fixture('bound',{model,effort:'high',expectedSelection:{model,effort:'high'}});
 expect(r.result?.status).toBe('review_attached');expect(r.writes).toBe(1);
});

test.each(['fast','default','mixed','upgrade','turn','stripped','forged','absent','missing','duplicate','drift','writable','unsafe-dir'])(
 '独验速度校验原生线程完整记录 %s',async kind=>{
  const model='gpt-6.3-astra',effort='high',service_tier=['default','upgrade'].includes(kind)?undefined:'fast';
  const r=await fixture('tier-'+kind,{model,effort,service_tier,expectedSelection:{model,effort,service_tier}});
  if(['fast','default'].includes(kind))expect(r.result?.status).toBe('review_attached');
  else expect(r.error).toBeTruthy();
  expect(r.writes).toBe(['fast','default'].includes(kind)?1:0);
 });
