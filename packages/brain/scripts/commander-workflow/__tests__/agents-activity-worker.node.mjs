import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {frozenNodeCommand} from '../../../src/orchestrator/__tests__/fixtures/frozen-node-command.js';
import {hostToolsAreQuiescent} from '../skill-tools-mcp.mjs';
import {openActivityOwnerChannel} from '../activity-owner-channel.mjs';
import {startSupervisedActivity} from '../../../src/orchestrator/activity-supervisor.js';
import {runAgentsActivity,runAgentsActivityWorker} from '../agents-activity-worker.mjs';

const request=()=>({identity:{task_id:'task',run_id:'run',activity_key:'collect',action_id:'a'.repeat(64),definition_sha256:'b'.repeat(64)},
  activity_key:'collect',activity_contract:{key:'collect'},skill_text:'执行 collect',tools_text:'只有受信工具',context:{run_tag:'run'},deadline_ms:Date.now()+5000});

test('单个 Activity 的冻结输入与受信工具传给 API，结果只作为待验提案',async()=>{
 const input=request(),workerTool={definition:{name:'worker_tool'},invoke:async()=>({})};
 let observed;
 const result=await runAgentsActivity(input,{apiKey:'fixture',model:'fixture-model',workerTool,invoke:async(options,skill)=>{
  observed={options,skill};return {text:JSON.stringify({outputs:{result:'ok'}}),cleanupStatus:'deleted'};
 }});
 assert.deepEqual(result,{proposal:{outputs:{result:'ok'}}});
 assert.equal(observed.options.workerTool,workerTool);
 assert.match(observed.options.prompt,/collect/);
 assert.match(observed.skill.files[0].content,/执行 collect/);
});

test('拒绝不同 Activity、未确认的会话清理或取消后的提案',async()=>{
 const input=request();
 await assert.rejects(runAgentsActivity({...input,activity_key:'other'},{apiKey:'fixture',model:'model'}),/agents_activity_identity_invalid/);
 await assert.rejects(runAgentsActivity(input,{apiKey:'fixture',model:'model',invoke:async()=>({text:'{}',cleanupStatus:'unconfirmed'})}),/agents_activity_cleanup_unconfirmed/);
 const controller=new AbortController();
 await assert.rejects(runAgentsActivity(input,{apiKey:'fixture',model:'model',signal:controller.signal,invoke:async()=>{controller.abort();return {text:'{}',cleanupStatus:'deleted'};}}),/agents_activity_cancelled/);
});

test('监督入口绑定当前 Activity 并通过现有宿主工具记录可复核回执',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agents-activity-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source=path.join(root,'tool.mjs');fs.writeFileSync(source,"console.log(JSON.stringify({state:'terminal',result:{exit_code:0}}));");
 const sha=createHash('sha256').update(fs.readFileSync(source)).digest('hex'),input=request();
 const deadline=input.deadline_ms,identity=input.identity;
 input.activity_contract.acceptance={document:{required_host_tools:['diagnostic']}};
 Object.assign(input,{cwd:root,work_dir:root,run:{task_id:identity.task_id,run_id:identity.run_id,definition_sha256:identity.definition_sha256,
  deadline_ms:deadline,contract:{activities:[input.activity_contract]}},activity_spec:{key:'collect',capability_kinds:['diagnostic']},
  host_tools:{config:{...frozenNodeCommand(root),entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:1000,response_paths:['state']},cwd:root,files:{'tool.mjs':sha},deadline_ms:deadline},tool_isolation:'registered_only'});
 const result=await runAgentsActivityWorker(input,{apiKey:'fixture',model:'model',assertOwner:async()=>{},invoke:async options=>{
  const receipt=await options.workerTool.invoke({sessionId:'sess_one',turnId:'turn_one',callId:'call_one',arguments:{kind:'diagnostic',args:[]},signal:new AbortController().signal});
  assert.equal(receipt.state,'terminal');assert.equal(fs.existsSync(receipt.evidence_ref),true);
  return {text:JSON.stringify({outputs:{ok:true}}),cleanupStatus:'deleted'};
 }});
 assert.deepEqual(result,{proposal:{outputs:{ok:true}}});
 assert.equal(hostToolsAreQuiescent(root,identity,deadline),true);
 const file=fs.readFileSync(path.join(root,'activity-input.json'),'utf8');
 assert(!file.includes('fixture'));
 await assert.rejects(runAgentsActivityWorker(input,{apiKey:'fixture',model:'model',assertOwner:async()=>{}}),/agents_activity_worker_already_started/);
});

test('未提供租约核验或未使用注册工具时不创建工作记录',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agents-activity-deny-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input={...request(),work_dir:root,host_tools:{},tool_isolation:'registered_only'};
 await assert.rejects(runAgentsActivityWorker(input,{apiKey:'fixture',model:'model'}),/agents_activity_worker_binding_invalid/);
 await assert.rejects(runAgentsActivityWorker({...input,tool_isolation:'unrestricted'}, {apiKey:'fixture',model:'model',assertOwner:async()=>{}}),/agents_activity_worker_binding_invalid/);
 assert.equal(fs.existsSync(path.join(root,'activity-input.json')),false);
});

test('提案执行使用的 Activity 合同必须与本轮冻结合同完全一致',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agents-activity-contract-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input={...request(),work_dir:root,host_tools:{},tool_isolation:'registered_only',
  run:{contract:{activities:[{key:'collect',rules:'frozen'}]}},activity_contract:{key:'collect',rules:'changed'}};
 await assert.rejects(runAgentsActivityWorker(input,{apiKey:'fixture',model:'model',assertOwner:async()=>{}}),/agents_activity_worker_binding_invalid/);
 assert.equal(fs.existsSync(path.join(root,'activity-input.json')),false);
});

test('真实独立 Worker 进程由持有者核权，并且工作记录不包含 API 凭据',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agents-activity-child-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input=request(),identity=input.identity,deadline=input.deadline_ms;
 input.activity_contract.acceptance={document:{required_host_tools:['diagnostic']}};
 const source=path.join(root,'tool.mjs');fs.writeFileSync(source,"if(process.env.OPENAI_AGENTS_API_KEY||process.env.FOUNDATION_ACTIVITY_OWNER)process.exit(3);console.log(JSON.stringify({state:'terminal'}));");
 const sha=createHash('sha256').update(fs.readFileSync(source)).digest('hex');
 Object.assign(input,{work_dir:root,run:{task_id:identity.task_id,run_id:identity.run_id,definition_sha256:identity.definition_sha256,
  deadline_ms:deadline,contract:{activities:[input.activity_contract]}},activity_spec:{key:'collect',capability_kinds:['diagnostic']},
  host_tools:{config:{...frozenNodeCommand(root),entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:1000,response_paths:['state']},cwd:root,files:{'tool.mjs':sha},deadline_ms:deadline},tool_isolation:'registered_only'});
 const mock=path.join(root,'mock.mjs');
 fs.writeFileSync(mock,`const session='sess_worker',turn='turn_worker';const action={type:'function_call',turn_id:turn,call_id:'call_one',name:'worker_tool',arguments:{kind:'diagnostic',args:[]}};
 const evt=(type,data={})=>({type,session_id:session,...data});
 const stream=[{type:'agent.session.created',session:{id:session}},evt('agent.session.turn.created',{turn:{id:turn,subagent_id:null}}),evt('agent.session.requires_action',{session:{id:session,required_actions:[action]}}),evt('agent.session.turn.output_text.done',{turn_id:turn,item_id:'m',output_index:0,content_index:0,text:'{\"outputs\":{\"ok\":true}}'}),evt('agent.session.turn.completed',{turn:{id:turn,subagent_id:null,status:'completed'}})];
 globalThis.fetch=async (url,options)=>{if(url.endsWith('/sessions')&&options.method==='POST')return new Response(stream.map(e=>'data: '+JSON.stringify(e)+'\\n\\n').join(''));
 if(url.endsWith('/'+session)&&!options.method)return Response.json({id:session,required_actions:[action]});
 if(url.endsWith('/events'))return new Response(null,{status:202});
 if(options.method==='DELETE')return Response.json({id:session,object:'agent.session.deleted',deleted:true});throw Error('unexpected');};`);
 let checks=0;
 const owner=await openActivityOwnerChannel({directory:root,identity,assertOwner:async()=>{checks++;}});
 t.after(()=>owner.close());
 const child=spawn(process.execPath,[new URL('../agents-activity-worker.mjs',import.meta.url).pathname],{stdio:['pipe','pipe','pipe'],
  env:{...process.env,NODE_OPTIONS:`--import=${mock}`,OPENAI_AGENTS_API_KEY:'fixture-secret-not-for-disk',OPENAI_AGENTS_MODEL:'fixture-model',FOUNDATION_ACTIVITY_OWNER:JSON.stringify(owner.descriptor)}});
 let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);child.stdin.end(JSON.stringify(input));
 const [code]=await once(child,'close');assert.equal(code,0,err);assert.deepEqual(JSON.parse(out),{proposal:{outputs:{ok:true}}});
 assert.ok(checks>=2);assert.equal(hostToolsAreQuiescent(root,identity,deadline),true);
 for(const file of ['activity-input.json','host-tools-binding.json'])assert(!fs.readFileSync(path.join(root,file),'utf8').includes('fixture-secret-not-for-disk'));
 await owner.close();
 const supervised=path.join(root,'private','supervised');
 const owner2=await openActivityOwnerChannel({directory:root,identity,assertOwner:async()=>{checks++;}});
 t.after(()=>owner2.close());
 const activity={budget:{max_duration_s:3,heartbeat_s:1},runtime:{entry:new URL('../agents-activity-worker.mjs',import.meta.url).pathname,cleanup_grace_s:1}};
 const previous=process.env.NODE_OPTIONS;process.env.NODE_OPTIONS=`--import=${mock}`;
 let started;
 try{started=startSupervisedActivity(supervised,identity,activity,{...input,work_dir:supervised}, {cwd:root,
   agentCredentials:{apiKey:'fixture-secret-not-for-disk',model:'fixture-model',owner:owner2.descriptor}},deadline);}
 finally{if(previous===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=previous;}
 const transport=await started;
 assert.equal(transport.exit_code,0,transport.stderr);assert.deepEqual(JSON.parse(transport.stdout),{proposal:{outputs:{ok:true}}});
 assert.equal(hostToolsAreQuiescent(supervised,identity,deadline),true);
 for(const file of ['manifest.json','request.json','result.json','activity-input.json','host-tools-binding.json']){
  const contents=fs.readFileSync(path.join(supervised,file),'utf8');
  assert(!contents.includes('fixture-secret-not-for-disk'));assert(!contents.includes(owner2.descriptor.token));
 }
});

test('监督器拒绝把 API 凭据传给非指定的 Activity Worker',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agents-supervisor-deny-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.writeFileSync(path.join(root,'other.mjs'),"console.log('wrong worker')");
 const directory=path.join(root,'action'),identity={run_id:'run',activity_key:'collect',action_id:'a'.repeat(64)};
 const activity={budget:{max_duration_s:3,heartbeat_s:1},runtime:{entry:path.join(root,'other.mjs'),cleanup_grace_s:1}};
 await assert.rejects(startSupervisedActivity(directory,identity,activity,{}, {cwd:root,
  agentCredentials:{apiKey:'fixture-secret',model:'model',owner:{socketPath:'/tmp/fixture',token:'a'.repeat(64)}}},Date.now()+3000),/activity_supervisor_credentials_invalid/);
 assert.equal(fs.existsSync(directory),false);
});
