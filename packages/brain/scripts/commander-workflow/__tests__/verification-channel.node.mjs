import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fixture,nativeFixture} from './app-server-fixture.mjs';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {verificationSession} from '../verification-channel.mjs';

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

async function scenario(t,agentRoot){
 const launch=fixture(t);
 const channel=spawn(process.execPath,['--input-type=module','-e',`
  import {serveVerification} from '${new URL('../verification-channel.mjs',import.meta.url).href}';
  import assert from 'node:assert/strict';
  let count=0;
  serveVerification(process,{mode:${agentRoot?"'managed'":'undefined'},async run(key,refs,prior,packet){
   assert.equal(++count,1);
   if(${!!agentRoot}){
    assert.equal(refs,undefined);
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
 const recover=()=>verificationSession({plan,run,store,verify:async()=>{},channel,agentRoot});
 launch.verification=await recover();
 return {launch,recover,saved};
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
 event(threadId,{type:'agentMessage',id:'parent',text:'PHASE_FACTS '+JSON.stringify(facts)});
 event(threadId,{type:'subAgentActivity',id:'bind',kind:'started',agentPath:'/root/final_readback',agentThreadId:child});
 if(variant!=='missing-read')cmd(child,'read2','/bin/cat '+files[0],data);
 cmd(child,'query',variant==='print'?'echo sample':'psql -X -A -t -q -c "SELECT value FROM facts WHERE id=42"','sample');
 fs.writeFileSync(proof,JSON.stringify({task_id:'${launch.taskId}',run_id:'${launch.runId}',phase:'final',verdict:'PASS',
  checks:[hash(data)],query_sha256:hash(variant==='different'?'other':'sample'),assessment:'对照独立读回核实该项。'}));
 event(child,{type:'fileChange',id:'proof',status:'completed',changes:[{kind:{type:'add'},path:proof}]});
 event(child,{type:'agentMessage',id:'checker',text:'PHASE_FACTS '+JSON.stringify({...facts,proof})});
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

test('打印假查询、查询摘要不符、未重读交件或未完成的子线程均不能取证',async t=>{
 for(const variant of ['print','different','missing-read','unfinished']){
  let calls=0;
  const {launch}=await scenario(t,{async phaseReadback(){calls++;}});
  await assert.rejects(runCodexWorkflowParent(launch,nativeFixture(phaseMessages(launch,variant)+request({instance_key:'final'}))),/verification_required/);
  assert.equal(calls,0);
 }
});
