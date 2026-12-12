import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createAgentsHostTool, bindAgentsHostTool } from '../agents-host-tool.mjs';
import { prepareHostTools, createHostToolCaller } from '../skill-tools-mcp.mjs';
import { frozenNodeCommand } from '../../../src/orchestrator/__tests__/fixtures/frozen-node-command.js';

test('受信绑定限定工具类别并将调用编号稳定映射为宿主回执编号',async()=>{
  const calls=[],caller={call:async request=>{calls.push(request);return {state:'terminal',exit_code:0,output:{ok:true}};}};
  const tool=createAgentsHostTool({caller,kinds:['diagnostic'],assertOwner:async()=>{}});
  assert.deepEqual(tool.definition.parameters.properties.kind.enum,['diagnostic']);
  const input={sessionId:'sess_one',turnId:'turn_one',callId:'call_one',arguments:{kind:'diagnostic',args:['summary']},signal:new AbortController().signal};
  await tool.invoke(input);await tool.invoke(input);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.match(calls[0].action_name,/^api_[a-f0-9]{64}$/);
  assert.deepEqual(calls[0].args,['summary']);
});

test('类别越界和所有权取消时不调用宿主',async()=>{
  let calls=0;const caller={call:async()=>{calls++;}};
  const signal=new AbortController();
  const tool=createAgentsHostTool({caller,kinds:['diagnostic'],assertOwner:async()=>{}});
  const identity={sessionId:'sess_one',turnId:'turn_one',callId:'call_one',signal:signal.signal};
  await assert.rejects(tool.invoke({...identity,arguments:{kind:'other',args:[]}}),/agents_host_tool_invalid/);
  signal.abort();
  await assert.rejects(tool.invoke({...identity,arguments:{kind:'diagnostic',args:[]}}),/agents_host_tool_cancelled/);
  assert.equal(calls,0);
});

test('真实冻结宿主调用器持久化回执并在同一调用重放时只运行一次',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agents-host-test-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const source=path.join(cwd,'tool.mjs');
  fs.writeFileSync(source,"import fs from 'node:fs';fs.appendFileSync('invocations','1');console.log(JSON.stringify({state:'terminal',result:{exit_code:0}}));");
  const hash=createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const identity={task_id:'task',run_id:'run',action_id:'action',attempt:1};
  const inputFile=path.join(cwd,'activity-input.json');
  fs.writeFileSync(inputFile,JSON.stringify({identity,activity_key:'collect'}));
  const binding=prepareHostTools({config:{...frozenNodeCommand(cwd),entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:2000,response_paths:['state','result.exit_code']},
    cwd,files:{'tool.mjs':hash},identity,activityKey:'collect',inputFile,directory:path.join(cwd,'host-private'),deadlineMs:Date.now()+30000});
  const tool=createAgentsHostTool({caller:createHostToolCaller(binding),kinds:['diagnostic'],assertOwner:async()=>{}});
  const input={sessionId:'sess_one',turnId:'turn_one',callId:'call_one',arguments:{kind:'diagnostic',args:[]},signal:new AbortController().signal};
  const first=await tool.invoke(input),again=await tool.invoke(input);
  assert.deepEqual(first,again);
  assert.equal(fs.readFileSync(path.join(cwd,'invocations'),'utf8'),'1');
  assert.equal(JSON.parse(fs.readFileSync(first.evidence_ref,'utf8')).state,'terminal');
});

test('取消正在运行的宿主工具会停止进程并保留未知回执',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agents-host-cancel-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const source=path.join(cwd,'tool.mjs');
  fs.writeFileSync(source,"import fs from 'node:fs';fs.writeFileSync('started',String(process.pid));setInterval(()=>{},1000);");
  const hash=createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const identity={task_id:'task',run_id:'run',action_id:'action',attempt:1},inputFile=path.join(cwd,'activity-input.json');
  fs.writeFileSync(inputFile,JSON.stringify({identity,activity_key:'collect'}));
  const binding=prepareHostTools({config:{...frozenNodeCommand(cwd),entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:4000,response_paths:['state']},
    cwd,files:{'tool.mjs':hash},identity,activityKey:'collect',inputFile,directory:path.join(cwd,'host-private'),deadlineMs:Date.now()+10000});
  const tool=createAgentsHostTool({caller:createHostToolCaller(binding),kinds:['diagnostic'],assertOwner:async()=>{}});
  const cancel=new AbortController(),input={sessionId:'sess_one',turnId:'turn_one',callId:'call_one',arguments:{kind:'diagnostic',args:[]},signal:cancel.signal};
  const pending=tool.invoke(input);
  const deadline=Date.now()+2000;
  while(!fs.existsSync(path.join(cwd,'started'))&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(fs.existsSync(path.join(cwd,'started')));
  const pid=Number(fs.readFileSync(path.join(cwd,'started'),'utf8'));
  const started=Date.now();cancel.abort();
  await assert.rejects(pending,/host_tool_unknown|agents_host_tool_cancelled/);
  assert.ok(Date.now()-started<2000,'取消后工具未及时停止');
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  const receipts=fs.readdirSync(binding.directory).filter(file=>file.endsWith('.json'));
  assert.equal(receipts.length,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(binding.directory,receipts[0]),'utf8')).state,'unknown');
  await assert.rejects(tool.invoke({...input,signal:new AbortController().signal}),/host_tool_unknown/);
});

test('宿主绑定必须匹配冻结任务、运行、Activity 与登记的工具类别',async()=>{
  const identity={task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64),definition_sha256:'b'.repeat(64)};
  const binding={identity,activity_key:'collect',kinds:['diagnostic','other'],registered_only:true,deadline_ms:5000};
  const run={task_id:'task',run_id:'run',deadline_ms:5000,definition_sha256:'b'.repeat(64),contract:{activities:[{key:'collect',acceptance:{document:{required_host_tools:['diagnostic']}}}]}};
  const activity={key:'collect',capability_kinds:['diagnostic','other']};
  const deps={makeCaller:()=>({call:async()=>({})})};
  const input={binding,run,activity,assertOwner:async()=>{},now:()=>1};
  const tool=bindAgentsHostTool(input,deps);
  assert.deepEqual(tool.definition.parameters.properties.kind.enum,['diagnostic']);
  for(const changed of [
    {binding:{...binding,identity:{...identity,run_id:'wrong'}}},
    {binding:{...binding,identity:{...identity,definition_sha256:'c'.repeat(64)}}},
    {run:{...run,contract:{activities:[{key:'other'}]}}},
    {run:{...run,contract:{activities:[{key:'collect',acceptance:{document:{required_host_tools:['not_registered']}}}]}}},
    {run:{...run,contract:{activities:[{key:'collect'}]}}},
    {binding:{...binding,activity_key:'wrong'}},
    {binding:{...binding,registered_only:false}},
    {activity:{...activity,capability_kinds:['absent']}},
    {binding:{...binding,deadline_ms:5001}},
  ]) assert.throws(()=>bindAgentsHostTool({...input,...changed},deps),/agents_host_binding_invalid/);
});
