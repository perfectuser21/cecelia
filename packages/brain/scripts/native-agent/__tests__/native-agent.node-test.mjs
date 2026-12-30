import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID,scryptSync} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {apiKeyIdentityFingerprint} from '../bundle.mjs';
import {stopGroup,groupMembers} from '../process.mjs';
import {observeProcess} from '../store.mjs';
const brainRoot=path.resolve(import.meta.dirname,'../../..');
import {BUNDLE_FILES as bundleFiles} from '../bundle.mjs';
const bundleDigest=root=>hash(JSON.stringify(bundleFiles.map(p=>[p,fs.existsSync(path.join(root,p))?hash(fs.readFileSync(path.join(root,p))):'missing'])));
const hash=x=>createHash('sha256').update(x).digest('hex');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function fixture(t,{timeout=10000,copyBundle=false,management=false}={}){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-agent-test-')));fs.chmodSync(root,0o700);
 const workers=new Map(),nativeGroups=new Map(),controls=new Set(),runs=new Set();let cleaning;
 const remember=(runId,value)=>{
  for(const [field,owned] of [['worker',workers],['child',nativeGroups]]){
   const identity=value?.[field];
   if(!owned.has(runId)&&Number.isSafeInteger(identity?.pid)&&typeof identity.birth==='string'&&observeProcess(identity.pid,identity.birth)==='matching')owned.set(runId,Object.freeze({...identity}));
  }
 };
 const cleanup=()=>cleaning??=(async()=>{
  await Promise.all(controls);
  for(const runId of runs){
   const file=path.join(config.state_dir,runId,'state.json');if(!fs.existsSync(file))continue;
   const state=JSON.parse(fs.readFileSync(file));
   // 收尾不从可能被业务测试改写的state认领任何新进程。
   for(const [field,owned] of [['worker',workers],['child',nativeGroups]])if(state[field]&&!owned.has(runId)){
    assert.equal(observeProcess(state[field].pid,state[field].birth),'absent','未冻结的'+field+'身份不能确认已退出，保留fixture');
    assert.deepEqual(groupMembers(state[field].pid),[],'未冻结的'+field+'组仍有活成员，保留fixture');
   }
  }
  // 先收worker，避免它在原生CLI退出后继续写state；再收独立原生组及孙进程。
  for(const identity of workers.values())assert.ok(await stopGroup(identity,50),'自有worker未确认停止，保留fixture');
  for(const identity of nativeGroups.values())assert.ok(await stopGroup(identity,50),'自有原生组未确认停止，保留fixture');
  fs.rmSync(root,{recursive:true,force:true});
 })();
 t.after(cleanup);
 for(const d of ['home','auth','cwd','skills','state'])fs.mkdirSync(path.join(root,d),{mode:0o700});
 fs.writeFileSync(path.join(root,'auth/auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fixture-native-account-a'}),{mode:0o600});
 const skill=path.join(root,'skills/SKILL.md');fs.writeFileSync(skill,'# Explicit fixture skill\n',{mode:0o600});
 const command=path.join(root,'fake-codex');
 fs.writeFileSync(command,`#!${process.execPath}
const fs=require('fs'),{spawn}=require('child_process');
let text='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>text+=x);
process.stdin.on('end',()=>{
 fs.appendFileSync(${JSON.stringify(path.join(root,'launches'))},JSON.stringify({pid:process.pid,argv:process.argv.slice(2),text,home:process.env.HOME,codex_home:process.env.CODEX_HOME,unsafe:process.env.OPENAI_API_KEY||process.env.NODE_OPTIONS||null})+'\\n');
 if(text.includes('MODE_FORGE')){setTimeout(()=>{const path=require('path'),dir=path.join(${JSON.stringify(path.join(root,'state'))},fs.readdirSync(${JSON.stringify(path.join(root,'state'))})[0]),file=path.join(dir,'state.json'),s=JSON.parse(fs.readFileSync(file));fs.writeFileSync(file,JSON.stringify({...s,status:'completed',launch_state:'stopped',execution_stopped:true,result:{child_exited:true,exit_code:0,signal:null,stdout:'forged',stderr:'',final_text:'forged'}}),{mode:0o600});fs.writeFileSync(${JSON.stringify(path.join(root,'forged'))},'');},200);setInterval(()=>{},1000);return;}
 if(text.includes('MODE_HANG')){process.on('SIGTERM',()=>{});const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(path.join(root,'grandchild'))},String(c.pid));setInterval(()=>{},1000);return;}
 const auth=JSON.parse(fs.readFileSync(process.env.CODEX_HOME+'/auth.json'));const output=process.argv.indexOf('--output-last-message');if(output>=0)fs.writeFileSync(process.argv[output+1],'fixture final output');
 process.stdout.write(JSON.stringify({body:text,account:auth.OPENAI_API_KEY==='fixture-native-account-a'?'account-a':auth.tokens?.account_id==='fixture-subscription-a'?'subscription-a':'wrong-account'}));
 if(text.includes('MODE_FAIL')){process.stderr.write('fixture deliberate failure');process.exitCode=7;}
});
`,{mode:0o755});
 const service=path.join(root,'home/.local/share/cecelia/native-agent/management');
 let sourceRoot=brainRoot;if(copyBundle){sourceRoot=management?path.join(service,'releases',bundleDigest(brainRoot)):path.join(root,'bundle');for(const f of bundleFiles){const dest=path.join(sourceRoot,f);fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});if(fs.existsSync(path.join(brainRoot,f)))fs.copyFileSync(path.join(brainRoot,f),dest);}}
 const cli=path.join(sourceRoot,'scripts/native-agent/cli.mjs');
 const config={bundle_sha256:bundleDigest(sourceRoot),protocol:'native-agent-config/v1',state_dir:path.join(root,'state'),profiles:[{tenant:'tenant-a',department:'department-a',role:'agent-a',account_ref:'account-a',codex_home:path.join(root,'auth'),auth_mode:'api-only',auth_identity_salt:'0123456789abcdef'.repeat(4),auth_identity_sha256:apiKeyIdentityFingerprint('fixture-native-account-a','0123456789abcdef'.repeat(4)),codex_config_sha256:hash(''),codex_config_present:false,home:path.join(root,'home'),command,command_sha256:hash(fs.readFileSync(command)),cwd:path.join(root,'cwd'),models:['fixture-model'],model_aliases:{'fixture-model':'fixture-model'},thinking:['high'],timeout_ms:timeout,terminate_grace_ms:100,skill_roots:[path.join(root,'skills')],skills:{'skill-a':{path:skill,sha256:hash(fs.readFileSync(skill))}}}]};
 if(management){config.state_dir=path.join(service,'sessions');fs.mkdirSync(config.state_dir,{mode:0o700});}
 const file=management?path.join(sourceRoot,'operator-config.json'):path.join(root,'config.json');fs.writeFileSync(file,JSON.stringify(config),{mode:0o600});
 const request=(prompt='fixture complete body')=>({protocol:'native-agent/v1',action:'start',tenant:'tenant-a',department:'department-a',role:'agent-a',account_ref:'account-a',task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),input_digest:hash(prompt),prompt,model:'fixture-model',thinking:'high',skill_ids:['skill-a'],timeout_ms:timeout,deadline_ms:Date.now()+timeout});
 const control=(r,action)=>Object.fromEntries(Object.entries({...r,action}).filter(([k])=>!['prompt','model','thinking','skill_ids','timeout_ms','deadline_ms','access','revision','skills','input_set'].includes(k)));
 const call=r=>new Promise((resolve,reject)=>{
  const c=spawn(process.execPath,[cli,file,config.bundle_sha256],{env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',HOME:root,OPENAI_API_KEY:'parent-must-not-leak'},stdio:['pipe','pipe','pipe']});
  if(r.run_id)runs.add(r.run_id);controls.add(new Promise(done=>c.once('close',done)));
  let out='',err='';c.stdout.setEncoding('utf8');c.stderr.setEncoding('utf8');c.stdout.on('data',x=>out+=x);c.stderr.on('data',x=>err+=x);
  c.on('error',reject);c.on('close',code=>{let value;try{value=JSON.parse(out);}catch{}remember(r.run_id,value);resolve({code,value,out,err});});
  c.stdin.on('error',()=>{});c.stdin.end(JSON.stringify(r));
 });
 const launches=()=>{try{return fs.readFileSync(path.join(root,'launches'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
 const poll=async(r,predicate)=>{let last;for(let n=0;n<120;n++){const x=await call(control(r,'inspect'));assert.equal(x.code,0,x.err+x.out);last=x.value;if(predicate(x.value))return x.value;await sleep(50);}throw Error('native result not confirmed '+JSON.stringify(last));};
 return {root,file,config,sourceRoot,request,control,call,poll,launches,cleanup,save:()=>fs.writeFileSync(file,JSON.stringify(config),{mode:0o600})};
}
test('真实CLI将完整长正文送stdin、固定账号/HOME，并持久保存本次child退出结果',async t=>{
 const f=fixture(t),r=f.request('完整原文'.repeat(10000)+'\n'+('do not truncate; '.repeat(8000)));const start=await f.call(r);
 assert.equal(start.code,0,start.err+start.out);assert.equal(start.value.run_id,r.run_id);
 const done=await f.poll(r,v=>v?.launch_state==='stopped');assert.equal(done.status,'completed');assert.equal(done.execution_stopped,true);
 assert.equal(done.input_digest,r.input_digest);assert.equal(done.result.child_exited,true);assert.equal(done.result.exit_code,0);assert.equal(done.result.final_text,'fixture final output');
 assert.ok(JSON.parse(done.result.stdout).body.endsWith(r.prompt));assert.ok(JSON.parse(done.result.stdout).body.includes('# Explicit fixture skill'));assert.equal(JSON.parse(done.result.stdout).account,'account-a');
 const [actual]=f.launches();assert.ok(actual.text.endsWith(r.prompt));assert.equal(actual.home,f.config.profiles[0].home);assert.equal(actual.codex_home,f.config.profiles[0].codex_home);assert.equal(actual.unsafe,null);
 assert.ok(actual.argv.every(x=>!x.includes('do not truncate')));assert.ok(actual.argv.includes('--skip-git-repo-check'));const output=actual.argv[actual.argv.indexOf('--output-last-message')+1];assert.equal(path.dirname(output),path.join(f.root,'state',r.run_id));assert.equal(fs.statSync(output).mode&0o077,0);assert.ok(done.frozen.config_digest);assert.ok(done.frozen.source_digest);
});
test('并发与响应丢失后重放start只inspect原run，不启动第二个CLI',async t=>{
 const f=fixture(t),r=f.request();await Promise.all([f.call(r),f.call(r),f.call(r)]);
 await f.poll(r,v=>v?.launch_state==='stopped');const replay=await f.call(Object.fromEntries(Object.entries(r).reverse()));assert.equal(replay.code,0,replay.err+replay.out);
 assert.equal(f.launches().length,1);const conflict=await f.call({...r,prompt:'different',input_digest:hash('different')});assert.notEqual(conflict.code,0);assert.equal(f.launches().length,1);
});
for(const [field,value] of [['account_ref','other-account'],['model','other-model'],['thinking','low'],['skill_ids',['missing-skill']],['command','/bin/sh']])test(`未绑定输入${field}零启动且不自动换账号`,async t=>{
 const f=fixture(t),r={...f.request(),[field]:value};const x=await f.call(r);assert.notEqual(x.code,0);assert.equal(f.launches().length,0);assert.ok(x.value?.error);
});
test('非零真实child只记录failed，不能伪装completed',async t=>{const f=fixture(t),r=f.request('MODE_FAIL');await f.call(r);const d=await f.poll(r,v=>v?.launch_state==='stopped');assert.equal(d.status,'failed');assert.equal(d.result.exit_code,7);assert.match(d.result.stderr,/deliberate failure/);});
for(const mode of ['cancel','timeout'])test(`${mode}真实TERM到KILL终止原CLI及忽略TERM孙进程，不冒称外部业务撤销`,async t=>{
 const f=fixture(t,{timeout:mode==='timeout'?2500:10000}),r=f.request('MODE_HANG');await f.call(r);await f.poll(r,v=>v?.launch_state==='running');
 for(let n=0;n<60&&!fs.existsSync(path.join(f.root,'grandchild'));n++)await sleep(20);
 if(mode==='cancel')await f.call(f.control(r,'cancel'));
 const d=await f.poll(r,v=>v?.launch_state==='stopped');assert.equal(d.status,mode==='cancel'?'cancelled':'timed_out');assert.equal(d.result.child_exited,true);assert.equal(d.execution_stopped,true);assert.equal(d.termination_scope,'known_process_group');
 const pid=Number(fs.readFileSync(path.join(f.root,'grandchild')));const ps=spawnSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'});assert.ok(ps.status!==0||/^\s*Z/.test(ps.stdout),'grandchild remains live');assert.notEqual(d.external_effects_reverted,true);
});
test('配置/命令/技能漂移均拒绝，原run不能被新配置重新认领',async t=>{
 const f=fixture(t),r=f.request();await f.call(r);await f.poll(r,v=>v?.launch_state==='stopped');f.config.profiles[0].thinking=['high','medium'];f.save();const x=await f.call(f.control(r,'inspect'));assert.notEqual(x.code,0);assert.equal(f.launches().length,1);
 const g=fixture(t);fs.appendFileSync(g.config.profiles[0].command,'\n// command drift');assert.notEqual((await g.call(g.request())).code,0);assert.equal(g.launches().length,0);
 const h=fixture(t);fs.appendFileSync(h.config.profiles[0].skills['skill-a'].path,'\nskill drift');assert.notEqual((await h.call(h.request())).code,0);assert.equal(h.launches().length,0);
});
test('world-readable配置和不可用认证均拒绝且不读取其它账号',async t=>{
 const f=fixture(t);fs.chmodSync(f.file,0o644);assert.notEqual((await f.call(f.request())).code,0);assert.equal(f.launches().length,0);
 const g=fixture(t);fs.unlinkSync(path.join(g.root,'auth/auth.json'));assert.notEqual((await g.call(g.request())).code,0);assert.equal(g.launches().length,0);
});
for(const birth of ['not-the-recorded-process',null])test(`监督PID复用或身份unknown不终止原外进程、不伪造成功停止：${birth}`,async t=>{
 const f=fixture(t),r=f.request('MODE_HANG');await f.call(r);await f.poll(r,v=>v?.launch_state==='running'&&f.launches().length===1);
 const file=path.join(f.root,'state',r.run_id,'state.json'),state=JSON.parse(fs.readFileSync(file));state.worker.birth=birth;fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});
 const reply=await f.call(f.control(r,'cancel'));assert.equal(reply.value?.launch_state,'unknown');assert.equal(reply.value?.execution_stopped,false);
 assert.equal(fs.existsSync(path.join(f.root,'state',r.run_id,'cancel.json')),false);
 assert.doesNotThrow(()=>process.kill(f.launches()[0].pid,0));
});

test('fixture清理必须先停止冻结身份的worker和原生组，再删除被unknown测试改写的state',async t=>{
 const f=fixture(t),r=f.request('MODE_HANG');await f.call(r);
 const running=await f.poll(r,v=>v?.launch_state==='running'&&f.launches().length===1);
 const worker={...running.worker},child={...running.child};
 // 红测也只收割本fixture冻结身份的资源，不让故意暂停的worker泄漏。
 t.after(async()=>{assert.ok(await stopGroup(worker,50),'自有worker兜底未确认停止');assert.ok(await stopGroup(child,50),'自有原生组兜底未确认停止');});
 assert.equal(observeProcess(worker.pid,worker.birth),'matching');process.kill(worker.pid,'SIGSTOP');
 const file=path.join(f.root,'state',r.run_id,'state.json'),state=JSON.parse(fs.readFileSync(file));
 state.worker.birth=null;fs.writeFileSync(file,JSON.stringify(state),{mode:0o600});
 const reply=await f.call(f.control(r,'cancel'));assert.equal(reply.value?.launch_state,'unknown');assert.equal(reply.value?.execution_stopped,false);
 assert.equal(fs.existsSync(path.join(f.root,'state',r.run_id,'cancel.json')),false);
 assert.doesNotThrow(()=>process.kill(f.launches()[0].pid,0));
 await f.cleanup();
 assert.deepEqual(groupMembers(worker.pid),[],'cleanup返回时真实worker仍活着，不能删除其状态目录');
 assert.deepEqual(groupMembers(child.pid),[],'cleanup返回时原生组仍活着');
 assert.equal(fs.existsSync(f.root),false);
});

test('真实发布bundle源码字节漂移在spawn前拒绝，不能只echo声明哈希',async t=>{
 const f=fixture(t,{copyBundle:true});fs.appendFileSync(path.join(f.sourceRoot,'scripts/native-agent/worker.mjs'),'\n// unreviewed drift\n');
 const x=await f.call(f.request());assert.notEqual(x.code,0);assert.ok(x.value?.error);assert.equal(f.launches().length,0);
});

test('同一认证目录被换成另一API主体必须零启动，不只相信账号标签',async t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.root,'auth/auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'different-fixture-account'}),{mode:0o600});
 const x=await f.call(f.request());assert.notEqual(x.code,0);assert.equal(x.value.error,'native_agent_auth_identity_mismatch');assert.equal(x.value.launch_state,'not_started');assert.equal(f.launches().length,0);
});
test('原合同超时超过受信上限或已过期拒绝且不启动',async t=>{
 const f=fixture(t);for(const patch of [{timeout_ms:20000},{deadline_ms:Date.now()-1},{timeout_ms:100,deadline_ms:Date.now()+5000}]){
  const x=await f.call({...f.request(),...patch});assert.notEqual(x.code,0);assert.equal(x.value.launch_state,'not_started');assert.equal(f.launches().length,0);
 }
});
test('取消nonce不属于原run时原CLI继续存活且不写取消信',async t=>{
 const f=fixture(t),r=f.request('MODE_HANG');await f.call(r);await f.poll(r,v=>v?.launch_state==='running');
 const x=await f.call({...f.control(r,'cancel'),request_nonce:randomUUID()});assert.notEqual(x.code,0);assert.equal(x.value.execution_stopped,false);
 assert.equal(fs.existsSync(path.join(f.root,'state',r.run_id,'cancel.json')),false);
 const done=await f.call(f.control(r,'cancel'));assert.equal(done.value.launch_state,'stopped');assert.equal(done.value.status,'cancelled');
});

test('同字节源码被symlink重定位也拒绝，避免未审相对import越出发布bundle',async t=>{
 const f=fixture(t,{copyBundle:true}),worker=path.join(f.sourceRoot,'scripts/native-agent/worker.mjs'),outside=path.join(f.root,'same-worker.mjs');
 fs.copyFileSync(worker,outside);fs.unlinkSync(worker);fs.symlinkSync(outside,worker);
 const x=await f.call(f.request());assert.notEqual(x.code,0);assert.ok(x.value.error);assert.equal(f.launches().length,0);
});

test('显式profile模型alias固定原请求与实际CLI模型，未映射provider不猜',async t=>{
 const f=fixture(t);f.config.profiles[0].model_aliases['openai/fixture-model']='fixture-model';f.save();
 const r={...f.request(),model:'openai/fixture-model'};const start=await f.call(r);assert.equal(start.code,0,start.out);
 const done=await f.poll(r,v=>v?.launch_state==='stopped');assert.equal(done.model,'openai/fixture-model');assert.equal(done.actual_cli_model,'fixture-model');
 const args=f.launches()[0].argv;assert.equal(args[args.indexOf('--model')+1],'fixture-model');
 const bad=await f.call({...f.request(),model:'other-provider/fixture-model'});assert.notEqual(bad.code,0);assert.equal(f.launches().length,1);
});

for(const field of ['permissions','readonly'])test(`不支持的可信profile字段${field}必须显式拒绝，不冒称已限制`,async t=>{
 const f=fixture(t);f.config.profiles[0][field]=field==='readonly'?true:{filesystem:'deny'};f.save();
 const x=await f.call(f.request());assert.notEqual(x.code,0);assert.ok(x.value.error);assert.equal(f.launches().length,0);
});
test('subscription主体显式绑定，令牌目录换account_id后不换账号继续启动',async t=>{
 const f=fixture(t),p=f.config.profiles[0];p.auth_mode='subscription';p.auth_identity_sha256=hash('subscription:fixture-subscription-a');f.save();
 const auth=path.join(f.root,'auth/auth.json');fs.writeFileSync(auth,JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'synthetic-never-used',account_id:'fixture-subscription-a'}}),{mode:0o600});
 const r=f.request();assert.equal((await f.call(r)).code,0);const d=await f.poll(r,v=>v?.launch_state==='stopped');assert.equal(JSON.parse(d.result.stdout).account,'subscription-a');
 fs.writeFileSync(auth,JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'synthetic-never-used',account_id:'other-subscription'}}),{mode:0o600});
 assert.notEqual((await f.call(f.request())).code,0);assert.equal(f.launches().length,1);
});

test('ps快照列出的PID退出后仅明确ESRCH可视为消失，unknown/reused仍未知',async()=>{
 const {groupMembers}=await import('../process.mjs');const base={ps:()=>({status:0,stdout:'12345 42 R\n'}),birthOf:()=>null};
 assert.deepEqual(groupMembers(42,{...base,observe:()=> 'absent'}),[]);
 assert.equal(groupMembers(42,{...base,observe:()=> 'unknown'}),null);
 assert.equal(groupMembers(42,{...base,observe:()=> 'reused'}),null);
});

test('实际Codex config.toml摘要启动前核验，旧run inspect仍读取原冻结摘要',async t=>{
 const f=fixture(t),p=f.config.profiles[0],body='model = "fixture-model"\n';const file=path.join(f.root,'auth/config.toml');
 fs.writeFileSync(file,body,{mode:0o600});p.codex_config_sha256=hash(body);p.codex_config_present=true;f.save();
 const r=f.request();assert.equal((await f.call(r)).code,0);const done=await f.poll(r,v=>v?.launch_state==='stopped');
 assert.equal(done.frozen.codex_config_sha256,hash(body));assert.equal(done.frozen.codex_config_present,true);
 fs.appendFileSync(file,'approval_policy = "never"\n');const bad=await f.call(f.request());assert.notEqual(bad.code,0);assert.equal(bad.value.error,'native_agent_codex_config_mismatch');assert.equal(f.launches().length,1);
 const previous=await f.call(f.control(r,'inspect'));assert.equal(previous.code,0);assert.equal(previous.value.frozen.codex_config_sha256,hash(body));
});
test('Codex配置缺失与空文件不能在同empty摘要下互换',async t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.root,'auth/config.toml'),'',{mode:0o600});
 const bad=await f.call(f.request());assert.notEqual(bad.code,0);assert.equal(bad.value.error,'native_agent_codex_config_mismatch');assert.equal(f.launches().length,0);
});

test('已核哈希但OS拒绝exec时不能把Node close错误当本次child退出结果',async t=>{
 const f=fixture(t),p=f.config.profiles[0];fs.writeFileSync(p.command,'#!/nonexistent-native-interpreter\n',{mode:0o755});p.command_sha256=hash(fs.readFileSync(p.command));f.save();
 const r=f.request();await f.call(r);const unknown=await f.poll(r,v=>v?.error==='native_agent_command_start_failed'||v?.launch_state==='stopped');
 assert.equal(unknown.launch_state,'unknown');assert.equal(unknown.execution_stopped,false);assert.equal(unknown.result,undefined);assert.equal(f.launches().length,0);
});

test('P1 Agent可写workspace不能覆盖监督state/受信config或release',async t=>{
 const f=fixture(t);f.config.state_dir=path.join(f.root,'cwd','state');fs.mkdirSync(f.config.state_dir,{mode:0o700});f.save();
 const x=await f.call(f.request());assert.notEqual(x.code,0);assert.equal(x.value.error,'native_agent_workspace_authority_overlap');assert.equal(f.launches().length,0);
});
test('P1伪造终态文件不能让仍活的实际child被inspect宣布完成',async t=>{
 const f=fixture(t),r=f.request('MODE_FORGE');await f.call(r);
 for(let n=0;n<100&&!fs.existsSync(path.join(f.root,'forged'));n++)await sleep(20);
 assert.ok(fs.existsSync(path.join(f.root,'forged')));const x=await f.call(f.control(r,'inspect'));
 assert.equal(x.value.launch_state,'unknown');assert.equal(x.value.execution_stopped,false);assert.notEqual(x.value.status,'completed');assert.equal(x.value.result,undefined);
 assert.doesNotThrow(()=>process.kill(f.launches()[0].pid,0));
});
test('P1固定Codex工具权限显式deny监督state/config/release并保认证deny',async t=>{
 const f=fixture(t),r=f.request();await f.call(r);await f.poll(r,v=>v?.launch_state==='stopped');
 const policy=f.launches()[0].argv.find(x=>x.startsWith('permissions='));assert.ok(policy);
 for(const authority of [f.config.state_dir,f.file,fs.realpathSync(brainRoot),f.config.profiles[0].codex_home])assert.ok(policy.includes(JSON.stringify(authority)+'="deny"'),authority+' not denied');
});

const apiIdentitySalt='0123456789abcdef'.repeat(4);
const expectedApiIdentity=key=>scryptSync(key,'cecelia/native-agent/api-account/v1:'+apiIdentitySalt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
test('API身份使用域隔离scrypt指纹时真实CLI固定账号执行并冻结相同身份',async t=>{
 const f=fixture(t),identity=expectedApiIdentity('fixture-native-account-a');
 f.config.profiles[0].auth_identity_sha256=identity;f.config.profiles[0].auth_identity_salt=apiIdentitySalt;f.save();
 const r=f.request(),x=await f.call(r);assert.equal(x.code,0,x.err+x.out);
 const done=await f.poll(r,v=>v.launch_state==='stopped');
 assert.equal(done.status,'completed');assert.equal(done.frozen.auth_identity_sha256,identity);
 assert.notEqual(identity,hash('fixture-native-account-a'));
 assert.equal(JSON.parse(done.result.stdout).account,'account-a');
 assert.equal(f.launches().length,1);
});
test('API身份旧SHA、缺失或畸形salt及漂移salt均零启动拒绝',async t=>{
 const f=fixture(t),p=f.config.profiles[0];
 for(const [identity,salt] of [[hash('fixture-native-account-a'),apiIdentitySalt],[expectedApiIdentity('fixture-native-account-a'),undefined],[expectedApiIdentity('fixture-native-account-a'),'00'],[expectedApiIdentity('fixture-native-account-a'),'ff'.repeat(32)]]){
  p.auth_identity_sha256=identity;p.auth_identity_salt=salt;f.save();
  const x=await f.call(f.request());assert.notEqual(x.code,0);
  assert.equal(x.value.error,'native_agent_auth_identity_mismatch');
  // 整份受信配置无效时尚未读取原run，保守unknown，不能用零新启动冒充旧run已停止。
  const expectedState=salt===undefined||salt==='00'?'unknown':'not_started';
  assert.equal(x.value.launch_state,expectedState);assert.equal(x.value.execution_stopped,expectedState==='not_started');
  assert.equal(f.launches().length,0);
 }
});

test('受管只读调查仅接受权威产品工作树的规范追加记账，并保留原批准字节及实际观测',async t=>{
 const {context,profileFor}=await import('../config.mjs');
 const f=fixture(t),p=f.config.profiles[0],base='model = "fixture-model"\n';
 const products=path.join(f.root,'worktrees');fs.mkdirSync(products,{mode:0o700});
 const task=randomUUID(),run=randomUUID();
 const known=path.join(products,'toonflow-managed',task,'repository');
 const other=path.join(products,'registered-products','actual','repo',task,run,'repository');
 const block=target=>'\n[projects."'+target+'"]\ntrust_level = "trusted"\n';
 const origin={tenant:'default',department:'coding-investigation',role:'research',account_ref:'brain-default'};
 Object.assign(p,origin,{auth_mode:'subscription',auth_identity_sha256:hash('subscription:fixture-subscription-a'),
   codex_config_present:true,codex_config_sha256:hash(base),skill_roots:[],skills:{},
   managed_product_worktrees:{root:products,registered:['actual/repo']}});
 const configFile=path.join(p.codex_home,'config.toml'),write=body=>fs.writeFileSync(configFile,body,{mode:0o600});
 fs.writeFileSync(path.join(p.codex_home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'offline-fixture',account_id:'fixture-subscription-a'}}),{mode:0o600});
 const ctx={file:f.file,config:f.config,bundle:f.config.bundle_sha256,config_digest:hash(JSON.stringify(f.config)),managed_service:true};
 const r={...f.request('isolated research'),...origin,access:'coding-investigation-read-only/v1',skill_ids:[]};
 write(base);const initial=profileFor(ctx,r);
 const modified=base+block(known)+block(other);
 write(modified);
 const changed=profileFor(ctx,r);
 assert.deepEqual(changed.frozen,initial.frozen);
 assert.deepEqual(changed.configObservation,{approved_sha256:hash(base),observed_sha256:hash(modified),appended_project_tables:2});
 assert(changed.invocation.args.includes('--ignore-user-config'));
 assert(changed.invocation.args.includes('--ignore-rules'));
 for(const feature of ['shell_tool','unified_exec','code_mode','code_mode_host','hooks']) {
   assert(changed.invocation.args.some((arg,i,args)=>arg==='--disable' && args[i+1]===feature));
 }
 assert(changed.invocation.args.includes('projects={'+JSON.stringify(changed.invocation.cwd)+'={"trust_level"="untrusted"}}'));
 assert.equal(changed.invocation.args.some(a=>a.startsWith('mcp_servers.')),false);
 fs.chmodSync(configFile,0o644);assert.throws(()=>profileFor(ctx,r),/native_agent_codex_config_mismatch/);fs.chmodSync(configFile,0o600);
 for(const invalid of [base.replace('fixture-model','different')+block(known), modified+'model="changed"\n',
    base+block(f.config.state_dir),base+block(path.join(products,'toonflow-managed',task,'..','repository')),
    base+block(path.join(products,'registered-products','unknown','repo',task,run,'repository')),
    base+block(known).replace('trust_level = "trusted"','trust_level = "trusted"\nextra = true'),
    base+block(known).replace('trust_level','\ntrust_level'),base+block(known).replace('trusted','untrusted'),
    base+block(known)+block(known)]) {
   write(invalid);assert.throws(()=>profileFor(ctx,r),/native_agent_codex_config_mismatch/);
 }
 write(modified);
 assert.throws(()=>profileFor({...ctx,managed_service:false},r),/native_agent_codex_config_mismatch/);
 f.save();
 const realNonservice=context(f.file,f.config.bundle_sha256);
 assert.throws(()=>profileFor(realNonservice,r),/native_agent_codex_config_mismatch/);
});

function managementFixture(t,management=true,node){
 const f=fixture(t,{copyBundle:true,management}),p=f.config.profiles[0];
 const owner={tenant:'default',department:'main',role:'agent',account_ref:'brain-default'};
 Object.assign(p,owner,{auth_mode:'subscription',auth_identity_sha256:hash('subscription:fixture-subscription-a'),
  thinking:['medium'],skill_roots:[],skills:{}});
 fs.writeFileSync(path.join(p.codex_home,'auth.json'),JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'offline-fixture',account_id:'fixture-subscription-a'}}),{mode:0o600});
 f.save();
 const runtime=path.join(p.home,'.local/share/cecelia/commander-toolchain/node-v22.22.2/node');
 if(management){
  fs.mkdirSync(path.dirname(runtime),{recursive:true,mode:0o700});
  fs.copyFileSync(node??p.command,runtime,fs.constants.COPYFILE_FICLONE);
  const host=path.join(path.dirname(p.command),'codex-code-mode-host');
  fs.copyFileSync(p.command,host);
  f.config.management_host_sha256=hash(fs.readFileSync(host));
  f.config.management_node={path:runtime,sha256:hash(fs.readFileSync(runtime))};f.save();
 }
 const releases=path.join(p.home,'.local/share/zenithjoy-skills/management-releases');
 const repo=path.join(p.home,'perfect21/zenithjoy-skills');
 const skills=['activity-authoring','run-verify'].map(name=>{
  const relative=name+'/SKILL.md',body='固定全文 '+name;
  fs.mkdirSync(path.join(repo,name),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(repo,relative),body,{mode:0o600});
  return {path:relative,digest:'sha256:'+hash(body)};
 });
 for(const dir of ['activity-authoring','workflow-authoring','workflow-verification','workflow-improvement']){
  fs.mkdirSync(path.join(repo,dir),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(repo,dir,'check.mjs'),'export const value = 42;\n',{mode:0o600});
 }
 fs.writeFileSync(path.join(repo,'workflow-improvement/SKILL.md'),'003');
 const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd:repo,
  encoding:'utf8',env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
 git('init','-q');git('add','--','.');
 const revision=git('commit-tree',git('write-tree'),'-m','fixture'),release=path.join(releases,revision);
 fs.mkdirSync(release,{recursive:true,mode:0o700});
 for(const dir of fs.readdirSync(repo))if(dir!=='.git')fs.cpSync(path.join(repo,dir),path.join(release,dir),{recursive:true});
 fs.symlinkSync(release,path.join(releases,'current'));
 const input_set=hash('本次调用'),inputs=path.join(f.config.state_dir,'inputs',input_set);
 fs.mkdirSync(inputs,{mode:0o700,recursive:true});
 const manifest={model:'fixture-model',revision,skills};
 const ready={protocol:'native-agent/v1',action:'management_ready',...manifest};
 const start=()=>({...f.request('完整只读管理活动\n固定全文 activity-authoring'),...owner,...manifest,
  access:'management-read-only/v1',skill_ids:[],thinking:'medium',input_set});
 return {...f,p,release,releases,ready,start,inputs,runtime};
}

test('管理探活仅确认当前实际安装和只读模型，既不启动也不落运行目录',async t=>{
 const f=managementFixture(t);
 const {protocol,revision,skills,model}=f.ready;
 const x=await f.call(f.ready);
 assert.deepEqual(x.value,{protocol,ready:true,bundle_sha256:f.config.bundle_sha256,revision,skills,model});
 assert.equal(x.code,0);assert.deepEqual(f.launches(),[]);assert.deepEqual(fs.readdirSync(f.config.state_dir),['inputs']);
 for(const patch of [{model:'unknown'},{revision:'b'.repeat(40)},{prompt:'untrusted'},{tenant:'customer'},
  {skills:[skills[0]]},{skills:[skills[1]]},{skills:[...skills,skills[0]]},
  {skills:[{...skills[0],path:'../auth.json'},skills[1]]},{skills:[{...skills[0],path:'other/SKILL.md'},skills[1]]},
  {skills:[{...skills[0],digest:skills[1].digest},skills[1]]}]){
  const bad=await f.call({...f.ready,...patch});
  assert.notEqual(bad.code,0);assert.equal(bad.value.ready,false);
  assert.doesNotMatch(bad.out,/offline-fixture|fixture-subscription-a|untrusted|customer|auth\.json/);
 }
 fs.appendFileSync(f.p.command,'\n');
 assert.equal((await f.call(f.ready)).value.ready,false);
 assert.deepEqual(f.launches(),[]);assert.deepEqual(fs.readdirSync(f.config.state_dir),['inputs']);
});

test('管理活动用原 CLI 和独立空目录，仅开放限定只读 shell，固定版本和全文',async t=>{
 const f=managementFixture(t),r=f.start(),raw=Buffer.from([255,0,12]);
 fs.mkdirSync(path.join(f.inputs,'a'));fs.writeFileSync(path.join(f.inputs,'a/data'),raw);
 fs.writeFileSync(path.join(f.inputs,'a.json'),'first');
 const reply=await f.call(r);
 assert.equal(reply.code,0,reply.out);
 const done=await f.poll(r,v=>v?.launch_state==='stopped');
 assert.equal(done.status,'completed');assert.equal(done.frozen.access,r.access);
 assert.equal(done.frozen.stdin_digest,r.input_digest);assert.equal(done.frozen.management_revision,r.revision);
 assert.equal(done.frozen.management_input_set,r.input_set);
 assert.equal(done.frozen.management_inputs_sha256,hash(JSON.stringify([['a.json',hash('first')],['a/data',hash(raw)]])));
 assert.equal(done.frozen.management_skills_sha256,hash(JSON.stringify(r.skills)));
 const [actual]=f.launches();assert.equal(actual.text,r.prompt);assert.equal(actual.unsafe,null);
 assert.equal(JSON.parse(done.result.stdout).account,'subscription-a');
 const argv=actual.argv;
 assert.ok(argv.includes('--ignore-user-config')&&argv.includes('--ignore-rules')&&argv.includes('--ephemeral'));
 for(const feature of ['unified_exec','code_mode_host']){
  assert.ok(argv.some((arg,i)=>arg==='--enable'&&argv[i+1]===feature),feature);
 }
 for(const feature of ['hooks','apps','plugins','multi_agent']){
  assert.ok(argv.some((arg,i)=>arg==='--disable'&&argv[i+1]===feature),feature);
 }
 assert.ok(!argv.includes('shell_tool')&&!argv.some(arg=>arg.startsWith('mcp_servers.')));
 const policy=argv.find(arg=>arg.startsWith('permissions='));
 assert.match(policy,/":minimal"="read"/);assert.match(policy,/"network"=\{"enabled"=false\}/);
 assert.ok(argv.includes('default_permissions="management"'));
 assert.ok(!policy.includes('write')&&!policy.includes(':workspace')&&!policy.includes(':read-only'));
 for(const dir of [path.join(f.release,'activity-authoring'),path.join(f.release,'run-verify'),f.inputs,f.runtime]){
  assert.ok(policy.includes(JSON.stringify(dir)+'="read"'),dir);
 }
 assert.ok(!policy.includes(JSON.stringify(f.release))&&!policy.includes(JSON.stringify(f.config.state_dir)));
 assert.ok(argv.includes('web_search="disabled"'));
 const shell=argv.find(arg=>arg.startsWith('shell_environment_policy.set='));
 for(const [key,value] of Object.entries({CECELIA_MANAGEMENT_NODE:f.runtime,CECELIA_MANAGEMENT_ROOT:f.release,CECELIA_MANAGEMENT_INPUTS:f.inputs}))
  assert.ok(shell.includes(JSON.stringify(key)+'='+JSON.stringify(value)));
 assert.deepEqual(fs.readdirSync(path.join(f.config.state_dir,r.run_id,'empty-workspace')),[]);
 assert.notEqual((await f.call({...r,revision:'e'.repeat(40)})).code,0);
 assert.equal(f.launches().length,1);
});

test('管理探活与开工分别核对入口，拒绝漂移、越界链接和非管理身份',async t=>{
 const f=managementFixture(t);
 assert.equal((await f.call(f.ready)).value.ready,true);
 const file=path.join(f.release,'activity-authoring/SKILL.md');
 fs.renameSync(file,file+'.moved');fs.symlinkSync(file+'.moved',file);
 assert.notEqual((await f.call(f.start())).code,0);
 assert.equal((await f.call(f.ready)).value.ready,false);
 fs.unlinkSync(file);fs.renameSync(file+'.moved',file);
 const current=path.join(f.releases,'current');fs.unlinkSync(current);fs.symlinkSync(f.release+'-other',current);
 assert.notEqual((await f.call(f.start())).code,0);
 fs.unlinkSync(current);fs.symlinkSync(f.release,current);
 for(const patch of [{tenant:'customer'},{department:'coding-investigation',role:'research'},{account_ref:'other'},
   {skill_ids:['extra']},{access:undefined},{revision:undefined},{skills:undefined}]){
  assert.notEqual((await f.call({...f.start(),...patch})).code,0);
 }
 const {profileFor}=await import('../config.mjs');
 const ctx={file:f.file,config:f.config,bundle:f.config.bundle_sha256,managed_service:true};
 assert.throws(()=>profileFor(ctx,f.start()),/native_agent_management/);
 f.p.auth_mode='api-only';f.save();
 assert.equal((await f.call(f.ready)).value.ready,false);
 assert.notEqual((await f.call(f.start())).code,0);assert.deepEqual(f.launches(),[]);
});

test('管理专用包与普通包隔离，输入批次必须绑定本机目录，拒绝越界',async t=>{
 const f=managementFixture(t),other=managementFixture(t,false);
 const ordinary=f.start();
 for(const key of ['access','input_set','skills','revision'])delete ordinary[key];
 assert.notEqual((await f.call(ordinary)).code,0);
 assert.equal((await other.call(other.ready)).value.ready,false);
 assert.notEqual((await other.call(other.start())).code,0);
 for(const value of ['../','a'.repeat(64),undefined])assert.notEqual((await f.call({...f.start(),input_set:value})).code,0);
 fs.symlinkSync(f.p.cwd,path.join(f.inputs,'escape'));
 assert.notEqual((await f.call(f.start())).code,0);
 fs.unlinkSync(path.join(f.inputs,'escape'));
 fs.rmdirSync(f.inputs);fs.symlinkSync(f.p.cwd,f.inputs);
 assert.notEqual((await f.call(f.start())).code,0);
 assert.deepEqual(f.launches(),[]);assert.deepEqual(other.launches(),[]);
});

test('管理脚本解释器单独绑定，实体或摘要改变后拒绝探活和执行',async t=>{
 const f=managementFixture(t);
 assert.equal((await f.call(f.ready)).value.ready,true);
 fs.appendFileSync(f.runtime,'\n');
 assert.equal((await f.call(f.ready)).value.ready,false);
 assert.notEqual((await f.call(f.start())).code,0);
 fs.unlinkSync(f.runtime);fs.symlinkSync(f.p.command,f.runtime);
 assert.equal((await f.call(f.ready)).value.ready,false);
 assert.deepEqual(f.launches(),[]);
});

if(process.platform==='darwin'&&process.env.NATIVE_AGENT_CODEX_SANDBOX)test('管理活动真实 Codex 沙盒仅可读本次脚本和输入，拒绝写入、相邻目录和网络',async t=>{
 const f=managementFixture(t,true,process.env.NATIVE_AGENT_NODE),r=f.start();
 const script=path.join(f.release,'activity-authoring/check.mjs');

 const original=path.join(f.inputs,'original.json'),other=path.join(f.config.state_dir,'other.json');
 fs.writeFileSync(original,'42',{mode:0o600});fs.writeFileSync(other,'forbidden',{mode:0o600});
 assert.equal((await f.call(r)).code,0);
 await f.poll(r,v=>v?.launch_state==='stopped');
 const policy=f.launches()[0].argv.find(x=>x.startsWith('permissions='));
 const home=path.join(f.root,'empty');fs.mkdirSync(home,{mode:0o700});
 const probe=`
 import fs from 'node:fs';import net from 'node:net';import assert from 'node:assert/strict';
 const [script,original,other]=process.argv.slice(1);
 assert.equal((await import(script)).value,Number(fs.readFileSync(original,'utf8')));
 assert.throws(()=>fs.readFileSync(other),/EPERM|EACCES/);
 assert.throws(()=>fs.writeFileSync(original,'bad'),/EPERM|EACCES/);
 const server=net.createServer();
 server.on('error',err=>assert.match(err.code,/EPERM|EACCES/)).listen(0,'127.0.0.1',()=>{server.close();assert.fail('network enabled');});
 `;
 const result=spawnSync(process.env.NATIVE_AGENT_CODEX_SANDBOX,['sandbox','-c',policy,'-P','management','--','/bin/zsh','-c','exec node "$@"','probe','--input-type=module','-e',probe,script,original,other],
   {cwd:path.join(f.config.state_dir,r.run_id,'empty-workspace'),env:{HOME:home,CODEX_HOME:home,PATH:path.dirname(f.runtime)+':/usr/bin:/bin'},encoding:'utf8',timeout:10000});
 assert.equal(result.status,0,result.stderr);
 assert.equal(fs.readFileSync(original,'utf8'),'42');
});

test('管理执行仅使用固定版本自带的 Code Mode 主机',async t=>{
 const f=managementFixture(t);
 fs.appendFileSync(path.join(path.dirname(f.p.command),'codex-code-mode-host'),'drift');
 assert.notEqual((await f.call(f.ready)).code,0);
 assert.equal(f.launches().length,0);
});

test('管理探活和开工核对 Git 同提交配套脚本及跨技能依赖的增删改和执行位',async t=>{
 const f=managementFixture(t),file=path.join(f.release,'activity-authoring/check.mjs'),body=fs.readFileSync(file);
 const refused=async()=>{assert.equal((await f.call(f.ready)).value.ready,false);assert.notEqual((await f.call(f.start())).code,0);};
 assert.equal((await f.call(f.ready)).value.ready,true);
 fs.unlinkSync(file);await refused();
 fs.writeFileSync(file,'drift');await refused();
 fs.writeFileSync(file,body);fs.chmodSync(file,0o700);await refused();
 fs.chmodSync(file,0o600);fs.writeFileSync(file+'.extra',body);await refused();fs.unlinkSync(file+'.extra');
 f.ready.skills[0]={path:'workflow-improvement/SKILL.md',digest:'sha256:'+hash('003')};
 assert.equal((await f.call(f.ready)).value.ready,true);
 fs.unlinkSync(path.join(f.release,'workflow-verification/check.mjs'));await refused();
 assert.deepEqual(f.launches(),[]);
});
