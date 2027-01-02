import test from 'node:test';
import {EventEmitter} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {prepareVerificationHost} from '../foundation-verification-host.mjs';
import {digest} from '../../../src/orchestrator/commander-decision.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fixture,nativeFixture} from './app-server-fixture.mjs';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {serveVerification,toolResponse,verificationSession} from '../verification-channel.mjs';

const args={instance_key:'final',order:'order-ref',delivery:'delivery-ref',readback:'readback-ref',review:''};
function request(params=args,thread='threadId'){
 return `
 const rows=fs.readFileSync('requests.jsonl','utf8').trim().split('\\n').map(x=>JSON.parse(x));
 const tool=rows.find(x=>x.method==='thread/start').params.dynamicTools[0];
 assert.equal(tool.name,'verify_workflow_instance');
 assert(goal.objective.includes('verify_workflow_instance'));
 assert.deepEqual(tool.inputSchema.properties.instance_key.enum,['final']);
 send({method:'item/tool/call',id:'verify-test',params:{
  threadId:${thread},turnId,callId:'call',tool:tool.name,arguments:${JSON.stringify(params)}
 }});
 `;
}

async function scenario(t,agentRoot,verify=async()=>{}){
 const launch=fixture(t);
 const channel=spawn(process.execPath,['--input-type=module','-e',`
  import {serveVerification} from '${new URL('../verification-channel.mjs',import.meta.url).href}';
  import assert from 'node:assert/strict';
  let count=0;
  serveVerification(process,{mode:${agentRoot?"'managed'":'undefined'},async run(key,refs,prior,packet){
   assert.equal(++count,1);
   if(${!!agentRoot}){
    assert.equal(refs,undefined);
    if(packet.readback.source==='fault')throw Error('/private/evidence/secret.json');
    if(packet.readback.source==='managed-fields')return {verdict:'FAIL',differences:['读回.matched','交件.activities'],missing:['读回.activities']};
    if(packet.readback.source==='unknown')return {verdict:'UNKNOWN',missing:['有效时段内的读回','private','交件.secret'],differences:[]};
    if(packet.readback.source==='mismatch')return {verdict:'FAIL',differences:['交件.vid','交件.vid','交件.private','/private/evidence/secret.json'],missing:['读回.count'],refs:['private']};
    if(packet.readback.source==='invalid')return {verdict:'FAIL',reason:'/private/evidence/secret.json'};
    assert.equal(packet.readback.source,'private-upstream');
    assert.deepEqual({instance_key:key,...packet.object.refs},${JSON.stringify(args)});
   }else assert.deepEqual({instance_key:key,...refs},${JSON.stringify(args)});
   assert.deepEqual(prior,[]);
   return {verdict:'PASS',evidence_sha256:'e'.repeat(64)};
  }});
 `],{stdio:['ignore','ignore','inherit','ipc']});
 t.after(()=>channel.kill());
 const saved=new Map();
 const store={
  lookup:id=>saved.get(id.action_id),
  reserve(id){return {created:!saved.has(id.action_id)};},
  settle(id,result){
   saved.set(id.action_id,{result,state:'settled',deadline_ms:launch.deadlineMs});
   return result;
  }
 };
 const run={task_id:launch.taskId,run_id:launch.runId,deadline_ms:launch.deadlineMs,
  runtime_revision:'b'.repeat(64),definition_sha256:'c'.repeat(64),input:launch.input};
 const plan={instances:[{key:'final',after:'work',scope:['work']}],binding_sha256:'a'.repeat(64)};
 if(agentRoot)plan.mode='managed';
 const recover=()=>verificationSession({plan,run,store,verify,channel,agentRoot});
 launch.verification=await recover();
 return {launch,recover,saved,store};
}

test('主线程经 app-server 动态工具和独立 IPC 调用，恢复只读同一回执',async t=>{
 const {launch,recover,saved}=await scenario(t);
 const native=nativeFixture(request());
 assert.equal((await runCodexWorkflowParent(launch,native)).exit_code,0);
 const response=JSON.parse(fs.readFileSync(path.join(native.invocations[0].options.cwd,'tool-response.json')));
 assert.equal(response.result.success,true);
 assert.equal(saved.size,1);
 assert(!JSON.stringify([...saved.values()]).includes(args.order));
 const resumed=await recover();
 assert.equal((await resumed.call(args)).verdict,'PASS');
 await assert.rejects(resumed.call({...args,order:'other'}),/verification_required/);
});

test('越权线程、原件正文、缺证和无调用均不得以正常退出结单',async t=>{
 for(const action of [request(args,"'other-thread'"),request({...args,order:{}}),request({...args,order:'other'}),'finishTurn();']){
  const {launch,saved}=await scenario(t);
  await assert.rejects(runCodexWorkflowParent(launch,nativeFixture(action)),/verification_required/);
  assert.equal(saved.size,0);
 }
});

function phaseMessages(launch,variant=''){
 return `
 const child='e4b1aa61-d2bd-4027-9c3a-eceeb8a6e3fc',cwd=process.cwd();
 const hash=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
 const variant=${JSON.stringify(variant)},files=['evidence/one.json'],proof='evidence/proof.json';
 const data=JSON.stringify({outputs:{sample:'private-test-data'},evidence:[]});
 fs.mkdirSync('evidence');fs.writeFileSync(files[0],data);
 const event=(threadId,item)=>notify('item/completed',{threadId,turnId,item});
 function cmd(threadId,id,command,aggregatedOutput){
  const item={type:'commandExecution',id,cwd,command};
  notify('item/started',{threadId,turnId,item});
  event(threadId,{...item,status:'completed',exitCode:0,aggregatedOutput});
 }
 const facts={phase:'final',files,verdict:'PASS'};
 cmd(threadId,'read1','/bin/cat '+files[0],data);
 if(variant!=='missing-parent')event(threadId,{type:'agentMessage',id:'parent',text:'PHASE_FACTS '+JSON.stringify(facts)});
 if(variant!=='unbound')event(threadId,{type:'subAgentActivity',id:'bind',kind:'started',agentPath:'/root/final_readback',agentThreadId:child});
 if(variant!=='missing-read')cmd(child,'read2','/bin/cat '+files[0],data);
 cmd(child,'query',variant==='print'?'echo sample':'psql -X -A -t -q -c "SELECT value FROM facts WHERE id=42"','sample');
 fs.writeFileSync(proof,JSON.stringify({task_id:'${launch.taskId}',run_id:'${launch.runId}',phase:'final',verdict:'PASS',
  checks:[hash(data)],query_sha256:hash(variant==='different'?'other':'sample'),assessment:'对照独立读回核实该项。'}));
 event(child,{type:'fileChange',id:'proof',status:'completed',changes:[{kind:{type:'add'},path:proof}]});
 const reply=['FAIL','UNKNOWN','wrong-activity','private-field'].includes(variant)
  ?{...facts,verdict:variant==='UNKNOWN'?variant:'FAIL',activity:variant==='wrong-activity'?'private':'work',
    field:variant==='private-field'?'private':'交件.vid'}:{...facts,proof};
 event(child,{type:'agentMessage',id:'checker',text:'PHASE_FACTS '+JSON.stringify(reply)});
 if(variant!=='unfinished')notify('turn/completed',{threadId:child,turn:{id:turnId,status:'completed'}});
 `;
}

test('受管工具只接受实例名，主线程及动作账均不持有私有原件，恢复不重复调用',async t=>{
 let reads=0;
 const {instance_key,...refs}=args;
 const {launch,recover,saved}=await scenario(t,{async phaseReadback(key,deadline,observations){
  assert.equal(observations.definition_sha256,'c'.repeat(64));
  assert.notEqual(observations.delivery.thread,observations.readback.thread);
  assert.deepEqual(observations.delivery.checks,observations.readback.checks);
  assert.match(observations.readback.query,/^[a-f0-9]{64}$/);
  assert.match(observations.readback.proof,/^[a-f0-9]{64}$/);
  assert.equal(key,instance_key);
  assert.equal(deadline,launch.deadlineMs);
  reads++;
  return {object:{refs},readback:{source:'private-upstream'}};
 }});
 await assert.rejects(launch.verification.call(args),/verification_required/);
 await assert.rejects(launch.verification.call({instance_key,packet:{}}),/verification_required/);
 assert.equal(reads,0);
 const native=nativeFixture(phaseMessages(launch)+request({instance_key}));
 assert.equal((await runCodexWorkflowParent(launch,native)).exit_code,0);
 const log=fs.readFileSync(path.join(native.invocations[0].options.cwd,'requests.jsonl'),'utf8');
 const tool=log.trim().split('\n').map(line=>JSON.parse(line)).find(x=>x.method==='thread/start').params.dynamicTools[0];
 assert.deepEqual(Object.keys(tool.inputSchema.properties),['instance_key']);
 assert.deepEqual(tool.inputSchema.required,['instance_key']);
 assert.doesNotMatch(log+JSON.stringify([...saved.values()]),/private-upstream|order-ref/);
 assert.doesNotMatch(fs.readFileSync(path.join(launch.runDir,'workflow-agent/native.jsonl'),'utf8'),/private-test-data|SELECT value/);
 assert.equal([...saved.values()][0].result.refs.length,3);
 assert.equal((await (await recover()).call({instance_key})).verdict,'PASS');
 assert.equal(reads,1);
 [...saved.values()][0].result.refs=[];
 await assert.rejects(recover(),/verification_required/);
});

test('受管宿主未授权或缺少读回时不允许结单',async t=>{
 await assert.rejects(scenario(t,{}),/verification_required/);
 const {launch,saved}=await scenario(t,{async phaseReadback(){throw Error('denied');}});
 await assert.rejects(runCodexWorkflowParent(launch,nativeFixture(phaseMessages(launch)+request({instance_key:'final'}))),/verification_required/);
 assert.equal(saved.size,0);
});

async function rejectedStage(launch,native,expected){
 await assert.rejects(runCodexWorkflowParent(launch,native),/verification_required/);
 const {result}=JSON.parse(fs.readFileSync(path.join(native.invocations[0].options.cwd,'tool-response.json')));
 assert.equal(result.success,false);
 assert.match(result.contentItems[0].text,expected);
 assert.match(result.contentItems[0].text,/停止依赖动作/);
 assert.doesNotMatch(JSON.stringify(result),/evidence|private|order-ref|SELECT|\/|Error|[a-f0-9]{64}/);
}

for(const [variant,expected] of [
 ['missing-parent',/主线程交件/],['unbound',/独立读回线程绑定/],['missing-read',/独立重读交件/],
 ['print',/独立查询/],['different',/独立核验报告/],['unfinished',/独立读回线程未完成/],
 ['changed',/原件变化或无法读取/],['removed',/原件变化或无法读取/]
])test('受管核验不放行且仅提示失败阶段 '+variant,async t=>{
 let calls=0;
 const {launch,saved}=await scenario(t,{async phaseReadback(){calls++;}},()=>{
  // 核验调用已到达，确保改动发生在独立报告完成之后。
  const cwd=native.invocations[0].options.cwd;
  if(variant==='changed')fs.appendFileSync(path.join(cwd,'evidence/one.json'),' ');
  if(variant==='removed')fs.unlinkSync(path.join(cwd,'evidence/proof.json'));
 });
 const native=nativeFixture(phaseMessages(launch,variant)+request({instance_key:'final'}));
 await rejectedStage(launch,native,expected);
 assert.equal(calls,0);
 assert.equal(saved.size,0);
});

for(const [failure,expected] of [
 ['source',/受管来源/],['host',/宿主核验/],['ledger',/动作账/],['ownership',/执行权/]
])test('受管核验不暴露内部异常 '+failure,async t=>{
 const fail=()=>{throw Error('/private/evidence/secret.json');};
 const {instance_key,...refs}=args;
 const {launch,saved,store}=await scenario(t,{async phaseReadback(){
  if(failure==='source')fail();
  return {object:{refs},readback:{source:failure==='host'?'invalid':'private-upstream'}};
 }},failure==='ownership'?fail:undefined);
 if(failure==='ledger')store.settle=fail;
 await rejectedStage(launch,nativeFixture(phaseMessages(launch)+request({instance_key:'final'})),expected);
 assert.equal(saved.size,0);
});

test('核验后校验瞬时失败，仅同一请求可以接续落账，未落账不能完成',async t=>{
 let calls=0;
 const {launch:{verification},saved}=await scenario(t,undefined,async()=>{
  if(++calls===2)throw Error('ownership unavailable');
 });
 await assert.rejects(verification.call(args),/ownership unavailable/);
 assert.throws(verification.requireComplete,/verification_required/);
 assert.equal(saved.size,0);
 await assert.rejects(verification.call({...args,readback:'different'}),/verification_required/);
 assert.throws(verification.requireComplete,/verification_required/);
 assert.equal((await verification.call(args)).verdict,'PASS');
 verification.requireComplete();
 assert.equal(saved.size,1);
});

test('动作账操作异常先查回原行，保留预约或已落账事实，不重做已通过核验',async t=>{
 for(const failure of ['reserve','before-settle','after-settle']){
  const {launch:{verification},store,saved}=await scenario(t);
  const operations=[],{lookup,settle}=store;
  let failed=false;
  store.lookup=id=>{operations.push('lookup');return lookup(id);};
  store.reserve=(id,{deadline_ms})=>{
   operations.push('reserve');
   assert.equal(saved.size,0);
   saved.set(id.action_id,{state:'reserved',deadline_ms,result:null});
   if(failure==='reserve')throw Error('transient');
   return {created:true};
  };
  store.settle=(id,result)=>{
   operations.push('settle');
   if(!failed&&failure==='before-settle'){failed=true;throw Error('transient');}
   const row=settle(id,result);
   if(failure==='after-settle')throw Error('transient');
   return row;
  };
  await assert.rejects(verification.call(args),/transient/);
  assert.throws(verification.requireComplete,/verification_required/);
  assert.equal(verification.passed(args.instance_key),false);
  const index=operations.length;
  assert.equal((await verification.call(args)).verdict,'PASS');
  assert.equal(operations[index],'lookup');
  verification.requireComplete();
  assert.equal(verification.passed(args.instance_key),true);
  assert.equal(operations.filter(op=>op==='reserve').length,1);
 }
});

test('落账响应丢失后不能认可被替换的持久回执',async t=>{
 const {launch:{verification},store,saved}=await scenario(t);
 const settle=store.settle;
 store.settle=(id,result)=>{
  settle(id,result);
  throw Error('lost response');
 };
 await assert.rejects(verification.call(args),/lost response/);
 [...saved.values()][0].result.evidence_sha256='f'.repeat(64);
 await assert.rejects(verification.call(args),/verification_required/);
 assert.throws(verification.requireComplete,/verification_required/);
});


for(const [source,verdict,differences,missing,activity] of [
 ['mismatch','FAIL',['交件.vid','其他项目'],['读回.count'],'work'],
 ['managed-fields','FAIL',['读回.matched','交件.activities'],['读回.activities'],'work'],
 ['unknown','UNKNOWN',[],['有效时段内的读回','其他项目'],undefined],
 ['fault','verifier_error',[],[],undefined]
])test('受管主线程经 IPC 获取脱敏诊断且不放行 '+source,async t=>{
 const {instance_key,...refs}=args;
 const {launch,saved}=await scenario(t,{async phaseReadback(){return {object:{refs},readback:{source}};}});
 const native=nativeFixture(phaseMessages(launch)+request({instance_key}));
 await rejectedStage(launch,native,/宿主核验/);
 const {result}=JSON.parse(fs.readFileSync(path.join(native.invocations[0].options.cwd,'tool-response.json')));
 const diagnostic=JSON.parse(result.contentItems[0].text);
 assert.deepEqual(diagnostic,{instance_key,verdict,differences,missing,...(activity?{activity}:{}),message:'核验未通过。宿主核验未确认，停止依赖动作。'});
 assert.equal(saved.size,0);
 assert.throws(launch.verification.requireComplete,/verification_required/);
});

test('文件模式真实宿主拒绝后同一实例可修正，跨活动不猜测归属',async t=>{
 const {sourceDir,taskId,runId,deadlineMs}=fixture(t);
 const source=`export const verificationVersion='1.0.0';
  export async function runActivity(input,fetch){
   const {verdict}=await fetch('readback',input.readback);
   return {verdict,missing:[],differences:verdict==='FAIL'?['交件.vid','private']:[],formal_release:false,evidence_sha256:'a'.repeat(64)};
  }`;
 fs.writeFileSync(path.join(sourceDir,'check.mjs'),source);
 const sha=createHash('sha256').update(source).digest('hex'),files={'check.mjs':sha};
 const id=randomUUID(),versionId=randomUUID(),revision='b'.repeat(40),workflow='sample',scope=['work','finish'];
 const contract={key:'verification',entry:'check.mjs#runActivity',version:'1.0.0',revision,skill_id:randomUUID(),files};
 const contract_sha256=digest(contract),binding={activity_id:id,version_id:versionId,...contract,contract_sha256};
 delete binding.key;
 const registry={id,status:'active',current_definition_version_id:versionId,activity_key:contract.key,contract,files,contract_sha256,
  version:{id:versionId,activity_id:id,contract_sha256,payload:{activity_id:id,contract}}};
 const {instance_key,...refs}=args;
 const input_mapping=Object.fromEntries(Object.keys(refs).map(key=>[key,'$input.final_'+key]));
 const plan={key:contract.key,entry:contract.entry,instances:[{key:instance_key,after:'finish',scope,activity_key:contract.key,input_mapping}]};
 const run={task_id:taskId,run_id:runId,deadline_ms:deadlineMs,runtime_revision:'b'.repeat(64),input:{}};
 let verdict='FAIL',saved;
 const host={registry,binding,source_origins:{[revision+':check.mjs']:{repo:'test/shared',path:'check.mjs',revision,digest:'sha256:'+sha}},
  expectedObject:()=>'one',resolvePointers:(_,mapped)=>mapped,
  fetchOriginal:(_,ref)=>({ref,verdict,id:taskId,run_id:runId,object_id:'one',workflow_key:workflow,scope,revision,phase:instance_key})};
 const server=prepareVerificationHost({host,workflow,keys:scope,job:{...run,runtime:{profile_ref:{revision}}},
  verified:[['activity-methods.json',JSON.stringify({workflow_key:workflow,verification:plan})]],stage:()=>({directory:sourceDir,recheck(){}})});
 const ipc=()=>Object.assign(new EventEmitter(),{connected:true});
 const worker=ipc(),channel=ipc();
 worker.send=message=>channel.emit('message',message);
 channel.send=message=>worker.emit('message',message);
 serveVerification(worker,server);
 const session=await verificationSession({plan,run,channel,verify:async()=>{},
  store:{lookup:()=>saved,reserve:()=>({created:true}),settle:(_,result)=>(saved=result)}});
 const call=()=>toolResponse(session,'main',{threadId:'main',tool:'verify_workflow_instance',arguments:args});
 const refusal=await call();
 assert.equal(refusal.success,false);
 const detail=JSON.parse(refusal.contentItems[0].text);
 assert.equal(detail.verdict,'FAIL');
 assert.deepEqual(detail.differences,['交件.vid','其他项目']);
 assert.equal(detail.activity,undefined);
 assert.equal(saved,undefined);
 assert.throws(session.requireComplete,/verification_required/);
 verdict='PASS';
 assert.equal((await call()).success,true);
 session.requireComplete();
});

test('未提供冻结实例时不回显请求参数或核验器异常',async()=>{
 const response=await toolResponse({mode:'managed',async call(_,stage){
  stage('host');
  throw Error('private');
 }},'main',{threadId:'main',tool:'verify_workflow_instance',arguments:{instance_key:'private'}});
 assert.equal(response.success,false);
 assert.equal(JSON.parse(response.contentItems[0].text).verdict,'verifier_error');
 assert.doesNotMatch(JSON.stringify(response),/private/);
});

for(const verdict of ['FAIL','UNKNOWN']){
 test('独立读回未放行时主线程取得有归属的诊断且不能结单 '+verdict,async t=>{
  let reads=0;
  const {launch,saved}=await scenario(t,{async phaseReadback(){reads++;}});
  const native=nativeFixture(phaseMessages(launch,verdict)+request({instance_key:'final'}));
  await rejectedStage(launch,native,/独立读回/);
  const {result}=JSON.parse(fs.readFileSync(path.join(native.invocations[0].options.cwd,'tool-response.json')));
  const info=JSON.parse(result.contentItems[0].text);
  assert.equal(info.verdict,verdict);
  assert.equal(info.activity,'work');
  assert.equal(info.source,'readback');
  assert.deepEqual(info[verdict==='FAIL'?'differences':'missing'],['交件.vid']);
  assert.doesNotMatch(info.message,/独立查询|补证/);
  assert.equal(reads,0);
  assert.equal(saved.size,0);
  assert.throws(()=>launch.verification.requireComplete());
 });
}

for(const [variant,expected] of [['wrong-activity',/报告/],['private-field',/其他项目/]]){
 test('独立读回不能夹带任意活动或字段 '+variant,async t=>{
  const {launch,saved}=await scenario(t,{async phaseReadback(){throw Error('unexpected');}});
  await rejectedStage(launch,nativeFixture(phaseMessages(launch,variant)+request({instance_key:'final'})),expected);
  assert.equal(saved.size,0);
 });
}

function phaseFixture(launch,parent){
 const {instance_key}=args;
 const workspace=launch.runDir,verification=launch.verification;
 const observer=verification.attach({workspace,taskId:launch.taskId,runId:launch.runId});
 const send=(threadId,item,method='item/completed')=>observer.observe(parent,{
  method,params:{threadId,item,turnId:'t',turn:{id:'t',status:'completed'}}
 });
 const bind=(id,suffix)=>send(parent,{id:randomUUID(),type:'subAgentActivity',kind:'started',
  agentPath:'/root/final_readback'+suffix,agentThreadId:id});
 const cmd=(threadId,command,aggregatedOutput)=>{
  const item={id:randomUUID(),type:'commandExecution',cwd:workspace,command,aggregatedOutput,status:'completed',exitCode:0};
  send(threadId,item,'item/started');
  send(threadId,item);
 };
 const delivery='evidence/one.json',data='{"outputs":{"count":1}}';
 fs.mkdirSync(path.join(workspace,'evidence'));
 fs.writeFileSync(path.join(workspace,delivery),data);
 const read=id=>cmd(id,'/bin/cat '+delivery,data);
 const submit=(id,proof)=>send(id,{id:randomUUID(),type:'agentMessage',text:'PHASE_FACTS '+JSON.stringify({
  phase:instance_key,files:[delivery],verdict:'PASS',proof
 })});
 const report=(id,file,query="1")=>{
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const result={task_id:launch.taskId,run_id:launch.runId,phase:instance_key,verdict:'PASS',
   checks:[sha(data)],query_sha256:sha(query),assessment:'独立查询一致'};
  fs.writeFileSync(path.join(workspace,file),JSON.stringify(result));
  send(id,{id:randomUUID(),type:'fileChange',status:'completed',changes:[{kind:{type:'add'},path:file}]});
  submit(id,file);
  send(id,null,'turn/completed');
 };
 return {send,bind,cmd,read,submit,report,delivery};
}

test('受管查库不可确认后，主线程补验原交件，独立线程不能沿用旧查询或报告',async t=>{
 const {instance_key,...refs}=args;
 const parent=randomUUID(),first=randomUUID(),second=randomUUID(),third=randomUUID();
 const {launch,saved,recover}=await scenario(t,{async phaseReadback(_,__,observations){
  assert.equal(observations.readback.thread,third);
  return {object:{refs},readback:{source:'private-upstream'}};
 }});
 const {send,bind,cmd,read,submit,report,delivery}=phaseFixture(launch,parent);
 const verification=launch.verification;
 const call=()=>toolResponse(verification,parent,{threadId:parent,tool:'verify_workflow_instance',arguments:{instance_key}});
 const denied=async reason=>{
  const response=await call();
  assert.equal(response.success,false);
  assert.match(response.contentItems[0].text,reason);
  assert.equal(saved.size,0);
 };
 const unknown=async thread=>{
  send(thread,{id:randomUUID(),type:'agentMessage',text:'PHASE_FACTS '+JSON.stringify({
   phase:instance_key,files:[delivery],verdict:'UNKNOWN',activity:'work',field:'private_field'
  })});
  send(thread,null,'turn/completed');
  const response=await call();
  assert.equal(response.success,false);
  assert.equal(saved.size,0);
  const info=JSON.parse(response.contentItems[0].text);
  assert.equal(info.verdict,'UNKNOWN');
  assert.equal(info.activity,'work');
  assert.deepEqual(info.missing,['其他项目']);
  assert.doesNotMatch(info.message,/private_field|read\.py/);
  return info.message;
 };
 const query='psql -XAtq -c "SELECT count FROM records WHERE id=7"';
 read(parent);submit(parent);
 bind(first,'');read(first);cmd(first,'python3 read.py','1');
 report(first,'evidence/first.json');
 await denied(/独立查询/);
 const firstHint=await unknown(first);
 assert.match(firstHint,/独立查询/);
 assert.match(firstHint,/final_readback__retry_2/);
 assert.match(firstHint,/不重做业务/);
 submit(parent);
 bind(first,'__retry_2');
 bind(randomUUID(),'__retry_02');
 await denied(/线程绑定/);
 bind(second,'__retry_2');
 await denied(/重读交件/);
 read(second);
 const retryHint=await unknown(second);
 assert.match(retryHint,/独立查询/);
 assert.doesNotMatch(retryHint,/__retry_|再次补证/);
 send(second,null,'turn/started');
 read(second);cmd(second,query,'1');
 submit(second,'evidence/first.json');
 await denied(/报告缺失/);
 report(second,'evidence/second.json');
 send(second,null,'turn/started');
 submit(second,'evidence/second.json');
 send(second,null,'turn/completed');
 await denied(/重读交件/);
 submit(parent);
 bind(third,'__retry_3');
 read(third);
 cmd(second,query,'1');
 report(second,'evidence/late.json');
 await denied(/独立查询/);
 cmd(third,query,'1');
 report(third,'evidence/second.json');
 await denied(/报告缺失/);
 assert.equal(verification.passed(instance_key),false);
 report(third,'evidence/third.json');
 assert.equal(verification.passed(instance_key),false);
 assert.equal((await call()).success,true);
 assert.equal(verification.passed(instance_key),true);
 assert.equal(verification.passed('other'),false);
 assert.equal((await recover()).passed(instance_key),true);
 assert.equal(saved.size,1);
});

test('仅当前独立线程重读后可取受管来源，异步换线程丢弃，成功只记录摘要不放行',async t=>{
 const launch=fixture(t),parent=randomUUID(),child=randomUUID(),other=randomUUID();
 const ipc=()=>Object.assign(new EventEmitter(),{connected:true});
 const worker=ipc(),channel=ipc();
 worker.send=message=>channel.emit('message',message);
 channel.send=message=>worker.emit('message',message);
 const rows=[{count:1}],request={instance_key:'final'};
 const plan={mode:'managed',read_keys:['final'],instances:[{key:'final',scope:['work'],after:'work'}]};
 let result=rows,calls=0,owned=true;
 serveVerification(worker,{...plan,read(key){
  assert.equal(key,'final');calls++;
  if(result instanceof Error)throw result;
  return result;
 }});
 const run={task_id:launch.taskId,run_id:launch.runId,deadline_ms:launch.deadlineMs,runtime_revision:'a'.repeat(64),input:{}};
 const verification=launch.verification=await verificationSession({plan,channel,run,store:{lookup(){}},
  verify:()=>assert.ok(owned),agentRoot:{phaseReadback(){throw Error('unexpected');}}});
 const {read,bind,submit,report}=phaseFixture(launch,parent);
 const query=(threadId,args=request)=>toolResponse(verification,parent,{threadId,tool:'read_verification_source',arguments:args});
 const refused=async attempt=>{
  const response=await attempt;
  assert.equal(response.success,false);
  assert.doesNotMatch(JSON.stringify(response),/private|count/);
 };
 read(parent);submit(parent);bind(child,'');
 await refused(query(child));
 read(child);
 await refused(query(parent));await refused(query(other));
 await refused(query(child,{...request,sql:'private'}));
 await refused(query(child,{instance_key:'other'}));
 owned=false;await refused(query(child));owned=true;
 assert.equal(calls,0);
 for(result of [[],[{}],['private'],[{private:'x'.repeat(1024*1024)}],Error('private')])await refused(query(child));
 assert.equal(calls,5);
 const pending=Promise.withResolvers();
 result=pending.promise;
 const stale=query(child);
 await new Promise(resolve=>setImmediate(resolve));
 await refused(query(child));
 bind(other,'__retry_2');read(other);pending.resolve(rows);
 await refused(stale);
 assert.equal(calls,6);
 result=rows;
 const response=await query(other);
 assert.equal(response.success,true);
 const raw=JSON.stringify(rows);
 assert.deepEqual(JSON.parse(response.contentItems[0].text),{rows,query_sha256:createHash('sha256').update(raw).digest('hex')});
 assert.equal(verification.passed('final'),false);
 report(other,'evidence/checked.json',raw);
 await refused(query(other));
 const decision=await toolResponse(verification,parent,{threadId:parent,tool:'verify_workflow_instance',arguments:request});
 assert.match(decision.contentItems[0].text,/受管来源/);
});
