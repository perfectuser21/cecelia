import {test,expect} from 'vitest';
import crypto from 'node:crypto'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import {shipManagedPr} from '../../coding-workflow/lib/codex-auth.mjs';
const taskId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',runId='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',head='a'.repeat(40),main='b'.repeat(40),epoch='2026-12-27 12:34:56.123456+00',repo='perfectuser21/cecelia',url=`https://github.com/${repo}/pull/42`;
async function fixture(change=()=>{}) {
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'pr-ship-')),bin=path.join(root,'bin');fs.mkdirSync(bin);
 const runDirectory=path.join(root,taskId,runId),turn=path.join(runDirectory,'.shipping-turn.fixture');fs.mkdirSync(turn,{recursive:true,mode:0o700});const output=path.join(turn,'final.json'),calls=path.join(root,'calls'),merged=path.join(root,'merged');
 const trusted={repo,branch:'cp-test',pr_number:42,pr_url:url,claim_epoch:epoch},request={action:'request_merge',task_id:taskId,run_id:runId,repo,pr:42,head,base:main};
 const candidateFull={task_id:taskId,current_run_id:runId,actor:'worker',repo,pr_number:42,pr_url:url,head_sha:head,pr_state:'OPEN',merged:false},sorted=x=>Array.isArray(x)?x.map(sorted):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sorted(x[k])])):x;
 const candidate={repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,main_sha:main,pr_base_sha:main,candidate_sha256:crypto.createHash('sha256').update(JSON.stringify(sorted(candidateFull))).digest('hex')};
 const ctx={trusted,request,candidate};change(ctx);fs.writeFileSync(output,ctx.duplicate?JSON.stringify(request).replace('{','{\"action\":\"other\",'):JSON.stringify(request));
 if(ctx.initialMerged)fs.writeFileSync(merged,'prior');
 const view={number:42,url,state:'OPEN',headRefName:'cp-test',headRefOid:head,isCrossRepository:false,baseRefName:'main',baseRefOid:ctx.remoteBase??main,mergedAt:null,mergeCommit:null},landed={...view,state:ctx.closeAfter?'CLOSED':'MERGED',mergedAt:'2026-12-28T00:00:00Z',mergeCommit:{oid:'c'.repeat(40)}};
 const gh=path.join(bin,'gh');fs.writeFileSync(gh,`#!/bin/sh\nif [ "$1" = api ]; then printf '%s\\n' '${JSON.stringify({strict:!ctx.noStrict,contexts:['required-check']})}'; elif [ "$2" = checks ]; then printf '%s\\n' '${JSON.stringify([{name:'required-check',workflow:'',bucket:ctx.badCI?'fail':'pass'}])}'; elif [ "$2" = view ]; then if [ -f '${merged}' ]; then printf '%s\\n' '${JSON.stringify(landed)}'; else printf '%s\\n' '${JSON.stringify(view)}'; fi; elif [ "$2" = merge ]; then printf 'merge\\n' >> '${calls}'; touch '${merged}'; exit ${ctx.dropMerge?1:0}; else exit 2; fi\n`);fs.chmodSync(gh,0o755);
 const watcher=path.join(root,'.managed-skills/.claude/skills/dev/scripts/watch-pr');fs.mkdirSync(path.dirname(watcher),{recursive:true});fs.writeFileSync(watcher,`#!/bin/sh\n${ctx.stubbornWatcher?"trap '' TERM\nsleep 5\n":ctx.slowWatcher?'sleep 2\n':''}case " $* " in *' --status-only '*) printf '%s\\n' '${JSON.stringify({kind:'STATUS',rows:[{kind:'merged',context:{owner:'perfectuser21',repo:'cecelia',number:42},facts:{headRefOid:head,baseRefName:'main'}}]})}';; *) printf '%s\\n' '${JSON.stringify({kind:ctx.badWatcher?'BLOCKER':'READY',scope:{kind:'single',pr:{kind:'ready-pr',context:{owner:'perfectuser21',repo:'cecelia',number:42},proof:{mergeability:'clear',threads:[],ci:{kind:'ci-clean'},gate:{state:'OPEN',draft:'not-draft'}}}}})}';; esac\n`);fs.chmodSync(watcher,0o755);
 let capabilityReads=0,readinessReads=0,taskReads=0;const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');const checked=Date.now();if(req.url===`/api/brain/tasks/${taskId}`)return res.end(JSON.stringify({id:taskId,status:'in_progress',
   managed_delivery:{execution_authority:{state:ctx.temporary&&++taskReads===1?'unconfirmed':'observed_running',claimer:'worker',claim_epoch:ctx.changeEpoch?'other':epoch,run_id:runId}},
   claimed_by:ctx.loseDuring?'other':'worker',claimed_at:'2026-12-27T12:34:56.123Z',payload:{current_run_id:runId,...ctx.selection,...(ctx.stopDuring?{stop_requested:true}:{})},result:{ship_candidate:candidateFull}}));if(req.url.includes('shipping-readiness')){
   readinessReads++;
   if(readinessReads===1&&ctx.pending){res.writeHead(409);return res.end('{}');}
   if(readinessReads===1&&ctx.drop)return req.socket.destroy();
   if(ctx.replaceIntent&&readinessReads===1){const file=path.join(runDirectory,fs.readdirSync(runDirectory).find(x=>x.startsWith('.managed-pr-intent-')));const bytes=fs.readFileSync(file);fs.renameSync(file,file+'.old');fs.writeFileSync(file,bytes,{mode:0o600});}
   return res.end(JSON.stringify({schema_version:'managed-pr-shipping-readiness/v1',task_id:taskId,run_id:runId,claimed_by:'worker',claim_epoch:ctx.badEpoch?'wrong':epoch,repo,branch:'cp-test',pr_number:42,pr_url:url,head_sha:head,main_sha:main,pr_base_sha:ctx.proofBase??main,candidate_sha256:ctx.wrongHash?'f'.repeat(64):candidate.candidate_sha256,required_checks:['required-check'],checked_at:new Date(checked).toISOString(),expires_at:new Date(checked+15000).toISOString()}));}
   capabilityReads++;
   if(ctx.interrupt&&capabilityReads===2)return req.socket.destroy();
   if(ctx.capLost&&capabilityReads>2){res.writeHead(409);return res.end('{}');}res.end(JSON.stringify({schema_version:'managed-candidate-patch/v1',task_id:taskId,run_id:runId,claimed_by:'worker',claim_epoch:epoch,candidate}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const previous=process.env.PATH;process.env.PATH=bin+':'+previous;let result,error;const timers=[],controller=new AbortController();if(ctx.interruptSignal)timers.push(setTimeout(()=>controller.abort('signal'),300));if(ctx.operatorMerge)timers.push(setTimeout(()=>fs.writeFileSync(merged,'operator'),500));if(ctx.stopAfter)timers.push(setTimeout(()=>{ctx.stopDuring=true;},300));if(ctx.loseAfter)timers.push(setTimeout(()=>{ctx.loseDuring=true;},300));
 try{const args={output,root,controller,api:`http://127.0.0.1:${server.address().port}`,taskId,runId,owner:'worker',trusted,expectedSelection:ctx.expectedSelection,waitBudgetMs:ctx.budget??2000,taskPollMs:50,remotePollMs:150};result=await shipManagedPr(args);if(ctx.repeat)result=await shipManagedPr(args);}catch(e){error=e.message;}
 finally{for(const timer of timers)clearTimeout(timer);process.env.PATH=previous;server.close();}
 const count=fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').length:0,files=fs.readdirSync(runDirectory).filter(x=>x.startsWith('.managed-pr-intent-')),intent=files.length?JSON.parse(fs.readFileSync(path.join(runDirectory,files[0]),'utf8')):null;fs.rmSync(root,{recursive:true,force:true});return {result,error,count,intent,readinessReads,capabilityReads};
}
test('显式意图通过只读门禁后仍不发合并请求',async()=>{const r=await fixture();expect(r.error).toBeUndefined();expect(r.result.status).toBe('unconfirmed');expect(r.count).toBe(0);expect(r.intent).toMatchObject({schema_version:'managed-pr-merge-intent/v1',task_id:taskId,run_id:runId,head_sha:head,main_sha:main});expect(r.intent).not.toHaveProperty('verdict');});
test.each([['领取变化',c=>{c.badEpoch=true;}],['严格保护缺失',c=>{c.noStrict=true;}],['必需检查失败',c=>{c.badCI=true;}],['watcher 阻塞',c=>{c.badWatcher=true;}],['远端 base 非受保护值',c=>{c.remoteBase='e'.repeat(40);}],['非本运行',c=>{c.request.run_id='cccccccc-cccc-cccc-cccc-cccccccccccc';}],['额外命令',c=>{c.request.command='touch /tmp/bad';}]])('合并门禁拒绝%s',async(_label,change)=>{const r=await fixture(change);expect(r.error||r.result?.status==='unconfirmed').toBeTruthy();expect(r.count).toBe(0);});
test('经服务端祖先证明的旧 PR base 只读验证',async()=>{const old='e'.repeat(40),r=await fixture(c=>{c.remoteBase=old;c.proofBase=old;c.candidate.pr_base_sha=old;});expect(r.result.status).toBe('unconfirmed');expect(r.count).toBe(0);});
test('原 PR 已合并只读回，不重新发送',async()=>{const r=await fixture(c=>{c.initialMerged=true;});expect(r.result.status).toBe('already_merged');expect(r.count).toBe(0);});

test('等待期间操作者合并后只读观察并交回',async()=>{const r=await fixture(c=>{c.operatorMerge=true;});expect(r.result.status).toBe('observed_merged');expect(r.count).toBe(0);});
test.each([['停止',c=>{c.stopAfter=true;}],['失权',c=>{c.loseAfter=true;}]])('等待期间%s即退出',async(_label,mutate)=>{const r=await fixture(mutate);expect(r.result.status).toBe('unconfirmed');expect(r.count).toBe(0);});

test('重复 JSON 字段不得成为显式意图',async()=>{const r=await fixture(c=>{c.duplicate=true;});expect(r.error).toBeTruthy();expect(r.intent).toBeNull();expect(r.count).toBe(0);});

test('执行权丢失时中止耗时 watcher 子进程',async()=>{const started=Date.now(),r=await fixture(c=>{c.slowWatcher=true;c.loseAfter=true;});expect(r.result?.status==='unconfirmed'||r.error).toBeTruthy();expect(r.count).toBe(0);expect(Date.now()-started).toBeLessThan(1600);},10000);

test('停止时强制结束拒绝终止的 watcher 进程组',async()=>{const started=Date.now(),r=await fixture(c=>{c.stubbornWatcher=true;c.stopAfter=true;});expect(r.result?.status==='unconfirmed'||r.error).toBeTruthy();expect(r.count).toBe(0);expect(Date.now()-started).toBeLessThan(2800);},10000);

test('等待期间 capability 不可确认立即退出',async()=>{const started=Date.now(),r=await fixture(c=>{c.capLost=true;});expect(r.result.status).toBe('unconfirmed');expect(r.count).toBe(0);expect(Date.now()-started).toBeLessThan(1600);});

test.each(['pending','drop','interrupt'])('只读等待在 %s 后重审，重新核实能力而不执行合并',async key=>{
 const r=await fixture(c=>{c[key]=true;c.budget=1100;});
 expect(r.count).toBe(0);expect(r.readinessReads).toBeGreaterThanOrEqual(3);
 expect(r.result).toMatchObject({status:'unconfirmed',reason:'wait_expired',readiness_seen:true});
});
test.each([['replaceIntent','intent_changed'],['wrongHash','readiness_changed']])('原件或证明变化即停止 %s',async(key,reason)=>{
 const r=await fixture(c=>{c[key]=true;c.budget=900;});
 expect(r.result).toMatchObject({status:'unconfirmed',reason});expect(r.count).toBe(0);
});
test('已失权不得写合并意图',async()=>{
 const r=await fixture(c=>{c.loseDuring=true;});expect(r.count).toBe(0);expect(r.intent).toBeNull();
});

test('只读重查瞬时不明的同一认领才可记录意图',async()=>{
 const r=await fixture(c=>{c.temporary=true;c.budget=900;});expect(r.intent).not.toBeNull();expect(r.result.readiness_seen).toBe(true);expect(r.count).toBe(0);
});
test('身份纪元变化拒绝记录意图',async()=>{
 const r=await fixture(c=>{c.changeEpoch=true;});expect(r.intent).toBeNull();expect(r.count).toBe(0);
});
test('外部终止时仅输出可追溯的终止原因',async()=>{
 const r=await fixture(c=>{c.interruptSignal=true;});expect(r.result).toMatchObject({status:'unconfirmed',reason:'interrupted'});expect(r.count).toBe(0);
});

test('独验后同档位换型号也不能生成交付意图',async()=>{
 const r=await fixture(c=>{
   c.expectedSelection={model:'gpt-6.2-sol',effort:'high'};
   c.selection={model:'gpt-6.1-sol',reasoning_effort:'high'};
 });
 expect(r.intent).toBeNull();expect(r.count).toBe(0);
});
