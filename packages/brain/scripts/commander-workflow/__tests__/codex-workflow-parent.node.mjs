import './workflow-app-server.node.mjs';
import './capability-cli.node.mjs';
import {capabilityTests} from './workflow-capabilities.node.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {appServerFixture} from './app-server-fixture.mjs';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {runWorkflowVerifier} from '../workflow-verifier.mjs';
import {readWorkflowResult,readRunReview} from '../workflow-result.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'workflow-parent-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sourceDir=path.join(root,'source'),runDir=path.join(root,'run'),home=path.join(root,'auth');
  for(const directory of [sourceDir,runDir,home]) fs.mkdirSync(directory,{mode:0o700});
  fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'fixture-credential'}),{mode:0o600});
  function pin(file,content) {
    const target=path.join(sourceDir,file);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,content);
    return {path:file,sha256:sha(content)};
  }
  return {
    sourceDir,runDir,workflowSkill:pin('workflow/SKILL.md','Open ../arbitrary-child/SKILL.md if needed'),
    supportFiles:[pin('arbitrary-child/SKILL.md','The workflow owns this method')],
    input:{sample:'fixture'},taskId:randomUUID(),runId:randomUUID(),deadlineMs:Date.now()+10000,
    codexAuth:{mode:'api-only',home},codex:{command:process.execPath,command_sha256:sha(fs.readFileSync(process.execPath))},
  };
}

function nativeFixture(action) {
  const source=appServerFixture(action);
  const invocations=[];
  return {invocations,spawnProcess(command,args,options){
    invocations.push({command,args,options});
    return spawn(process.execPath,['-e',source],options);
  }};
}
capabilityTests(fixture,nativeFixture);
test('one headless Codex receives only the Workflow entry and task input',async t=>{
  const launch=fixture(t);
  launch.cleanupDeadlineMs=launch.deadlineMs+3000;
  launch.resources={device:{connection:'localfilesystem:/tmp/read-only-device.sock'}};
  const native=nativeFixture(`
    fs.writeFileSync('prompt.txt',goal.objective);
    finishTurn();
  `);
  const result=await runCodexWorkflowParent(launch,native);
  assert.equal(result.exit_code,0);
  assert.equal(native.invocations.length,1);
  const {args,options}=native.invocations[0];
  assert(args.includes('app-server'));
  for(const setting of ['skills.include_instructions=false','tool_output_token_limit=1536']){
    assert.equal(args[args.indexOf(setting)-1],'-c',setting);
  }
  assert(!args.includes('exec'));
  assert(!args.includes('--ephemeral'));
  assert(args.includes('multi_agent_v2'));
  assert(!args.includes('multi_agent_v2_dynamic_tools'));
  assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(options.env.CODEX_HOME,launch.codexAuth.home);
  assert(fs.existsSync(path.join(options.env.CODEX_HOME,'auth.json')));
  assert(!args.some(arg=>/^(default_permissions|permissions|approval_policy|sandbox_mode)=/.test(arg)));
  assert(!fs.existsSync(path.join(launch.runDir,'workflow-agent','session-auth')));
  const prompt=fs.readFileSync(path.join(options.cwd,'prompt.txt'),'utf8');
  assert.match(prompt,/分段完整读取.*workflow\/SKILL\.md/);
  assert.match(prompt,/截断.*原件/);
  assert.match(prompt,/task_id.*run_id.*作用域.*有效期.*evidence/);
  assert.match(prompt,/workflow-run-input\.json/);
  const input=JSON.parse(fs.readFileSync(path.join(options.cwd,'../frozen/workflow-run-input.json'),'utf8'));
  assert.equal(input.deadline_ms,launch.deadlineMs);
  assert.equal(input.cleanup_deadline_ms,launch.cleanupDeadlineMs);
  assert.deepEqual(input.resources,launch.resources);
  assert.deepEqual(input.input,launch.input);
  assert.doesNotMatch(prompt,/arbitrary-child|spawn_agent|activity_input|activity_deliver|fixture-credential/);
  assert.equal(fs.readFileSync(path.join(options.cwd,'../frozen/arbitrary-child/SKILL.md'),'utf8'),'The workflow owns this method');
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_already_started/);
  assert.equal(native.invocations.length,1);
});

test('持久化线程归属本单，协作回执与现有独立验收兼容',async t=>{
  const launch=fixture(t),child=randomUUID();
  const native=nativeFixture(`
    notify('item/completed',{turnId,item:{type:'collabAgentToolCall',tool:'wait',id:'tool',status:'completed',
      senderThreadId:threadId,receiverThreadIds:['${child}'],agentsStates:{'${child}':{status:'completed'}}}});
    finishTurn();
  `);
  const receipt=await runCodexWorkflowParent(launch,native);
  const file=path.join(launch.runDir,'workflow-agent','thread.json');
  const binding=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  const events=fs.readFileSync(receipt.transcript_path,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const parent=events.find(event=>event.type==='thread.started')?.thread_id;
  assert(parent && parent!==child);
  assert.deepEqual(binding,{task_id:launch.taskId,run_id:launch.runId,thread_id:parent});
  const wait=events.find(event=>event.type==='item.completed'&&event.item.type==='collab_tool_call')?.item;
  assert.equal(wait?.status,'completed');
  assert.equal(wait.tool,'wait');
  assert.equal(wait.sender_thread_id,parent);
  assert.deepEqual(wait.receiver_thread_ids,[child]);
  assert(events.some(event=>event.type==='turn.completed'&&event.thread_id===parent));
});

test('主进程意外退出只恢复本轮原线程，不重建目标或重新接单',async t=>{
  const launch=fixture(t);
  const native=nativeFixture(`
    if(!fs.existsSync('interrupted')){
      fs.writeFileSync('interrupted',threadId);
      process.exit(1);
    }
    assert.equal(threadId,fs.readFileSync('interrupted','utf8'));
    finishTurn();
  `);
  const registrations=[];
  launch.registerAgentRoot=async pid=>{
    registrations.push(['register',pid]);
    return ()=>registrations.push(['revoke',pid]);
  };
  const result=await runCodexWorkflowParent(launch,native);
  assert.equal(result.exit_code,0);
  assert.equal(native.invocations.length,2);
  assert.deepEqual(registrations.map(([action])=>action),['register','revoke','register','revoke']);
  assert.equal(registrations[0][1],registrations[1][1]);
  assert.equal(registrations[2][1],registrations[3][1]);
  const cwd=native.invocations[0].options.cwd;
  const requests=fs.readFileSync(path.join(cwd,'requests.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(requests.filter(r=>r.method==='thread/start').length,1);
  const resumed=requests.filter(r=>r.method==='thread/resume');
  assert.equal(resumed.length,1);
  assert.equal(resumed[0].params.threadId,fs.readFileSync(path.join(cwd,'interrupted'),'utf8'));
  assert.equal(requests.filter(r=>r.method==='thread/goal/set'&&r.params.objective).length,1);
});

test('two Workflow Skills register their own real child before prompt and revoke on completion or abort',async t=>{
  for(const workflow of ['first','second']){
    const launch=fixture(t);
    fs.writeFileSync(path.join(launch.sourceDir,'workflow/SKILL.md'),workflow);
    launch.workflowSkill.sha256=sha(workflow);
    const abort=new AbortController(),marks=[];
    launch.signal=abort.signal;
    const marker=path.join(launch.runDir,'workflow-agent','workspace','received');
    const native=nativeFixture(`
      fs.writeFileSync('received',String(process.pid));
      if(${JSON.stringify(workflow)}==='first')finishTurn();
    `);
    launch.registerAgentRoot=async pid=>{
      marks.push(['register',pid]);
      process.kill(pid,0);
      await new Promise(resolve=>setTimeout(resolve,100));
      assert(!fs.existsSync(marker),'prompt sent before registration');
      if(workflow==='second'){
        const watch=setInterval(()=>{
          if(!fs.existsSync(marker))return;
          clearInterval(watch);
          abort.abort();
        },5);
        t.after(()=>clearInterval(watch));
      }
      return ()=>marks.push(['revoke',pid]);
    };
    if(workflow==='first')await runCodexWorkflowParent(launch,native);
    else await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_aborted/);
    const pid=Number(fs.readFileSync(marker,'utf8'));
    assert.deepEqual(marks,[['register',pid],['revoke',pid]]);
    assert.deepEqual(native.invocations.map(i=>i.options.stdio),[['pipe','pipe','pipe']]);
  }
});

test('registered Codex inherits the local business address without the registration channel',async t=>{
  const launch=fixture(t),native=nativeFixture();
  const businessSocket='/private/tmp/foundation-business.sock';
  const old=process.env.FOUNDATION_BUSINESS_SOCKET;
  process.env.FOUNDATION_BUSINESS_SOCKET=businessSocket;
  t.after(()=>{
    if(old===undefined)delete process.env.FOUNDATION_BUSINESS_SOCKET;
    else process.env.FOUNDATION_BUSINESS_SOCKET=old;
  });
  launch.registerAgentRoot=async()=>()=>{};
  await runCodexWorkflowParent(launch,native);
  const {env,stdio}=native.invocations[0].options;
  assert.equal(env.FOUNDATION_BUSINESS_SOCKET,businessSocket);
  assert.equal(env.FOUNDATION_AGENT_ROOT_CONTROL_FD,undefined);
  assert.equal(env.COMMANDER_AGENT_ROOT_SCOPE,undefined);
  assert.deepEqual(stdio,['pipe','pipe','pipe']);
  const ordinary=fixture(t),unregistered=nativeFixture();
  await runCodexWorkflowParent(ordinary,unregistered);
  assert.equal(unregistered.invocations[0].options.env.FOUNDATION_BUSINESS_SOCKET,undefined);
});

test('a missing root acknowledgement stops Codex before delivering its prompt',async t=>{
  const launch=fixture(t);
  const native=nativeFixture(`
    fs.writeFileSync('unexpected','prompt');
  `);
  let root;
  launch.registerAgentRoot=async pid=>{
    root=pid;
    process.kill(pid,0);
    throw Error('registrar_unavailable');
  };
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_registration_failed/);
  assert(!fs.existsSync(path.join(native.invocations[0].options.cwd,'unexpected')));
  assert(!fs.existsSync(path.join(native.invocations[0].options.cwd,'requests.jsonl')));
  assert.throws(()=>process.kill(root,0),{code:'ESRCH'});
});

test('unpublished paths, drift and private inputs fail before launch',async t=>{
  const launch=fixture(t),native=nativeFixture();
  await assert.rejects(runCodexWorkflowParent({...launch,workflowSkill:{...launch.workflowSkill,sha256:'0'.repeat(64)}},native),/workflow_parent_skill_drift/);
  await assert.rejects(runCodexWorkflowParent({...launch,workflowSkill:{...launch.workflowSkill,path:'../auth/auth.json'}},native),/workflow_parent_skill_path/);
  await assert.rejects(runCodexWorkflowParent({...launch,input:{authorization:'fixture'}},native),/workflow_parent_input_private/);
  await assert.rejects(runCodexWorkflowParent({...launch,cleanupDeadlineMs:launch.deadlineMs-1},native),/workflow_parent_request_invalid/);
  await assert.rejects(runCodexWorkflowParent({...launch,resources:{service:{token:'private',api_key:'private'}}},native),/workflow_parent_input_private/);
  assert.equal(native.invocations.length,0);
});

test('deadline ends the one process, and a failed process cannot be started again',async t=>{
  const launch=fixture(t),native=nativeFixture('setInterval(()=>{},1000)');
  launch.deadlineMs=Date.now()+350;
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_deadline/);
  const next={...launch,deadlineMs:Date.now()+10000};
  await assert.rejects(runCodexWorkflowParent(next,native),/workflow_parent_already_started/);
  assert.equal(native.invocations.length,1);
});


test('a result file is optional and cannot point outside the run workspace',async t=>{
  const launch=fixture(t);
  await runCodexWorkflowParent(launch,nativeFixture());
  const filename=path.join(launch.runDir,'workflow-agent','workspace','workflow-result.json');
  assert.equal(readWorkflowResult(launch.runDir),undefined);
  fs.symlinkSync(path.join(launch.codexAuth.home,'auth.json'),filename);
  assert.throws(()=>readWorkflowResult(launch.runDir),{code:'ELOOP'});
  fs.unlinkSync(filename);
  const receipt={task_id:launch.taskId,run_id:launch.runId,status:'completed',
    summary:'结果已核实',evidence:[{ref:'record:42'}]};
  fs.writeFileSync(filename,JSON.stringify(receipt));
  assert.deepEqual(readWorkflowResult(launch.runDir),receipt);
});


test('independent verifier refuses undeclared imports and checks frozen dependencies',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'workflow-verify-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const entry='verify.mjs',helper='fact.mjs';
  const bytes={
    [entry]:`import {evidence} from './fact.mjs'; export async function verifyWorkflowDelivery(){return {verified:true,evidence};}`,
    [helper]:`export const evidence=[{ref:'ledger:42'}];`,
  };
  for(const [file,source] of Object.entries(bytes))fs.writeFileSync(path.join(root,file),source);
  const files=Object.fromEntries(Object.entries(bytes).map(([name,source])=>[name,createHash('sha256').update(source).digest('hex')]));
  const verify=fileMap=>runWorkflowVerifier({entry,profile:{cwd:root,files:fileMap},run:{},runDir:root,result:{},deadlineMs:Date.now()+4000});
  assert.equal(await verify({[entry]:files[entry]}),undefined);
  assert.deepEqual(await verify(files),{verified:true,evidence:[{ref:'ledger:42'}]});
  fs.appendFileSync(path.join(root,helper),'// source drift');
  assert.equal(await verify(files),undefined);
});

test('frozen verifier receives an independent result without the Agent socket or control environment',async t=>{
  const root=fixture(t).sourceDir,entry='verify.mjs';
  const script=`export function verifyWorkflowDelivery({businessReadback}){
    if(process.env.FOUNDATION_BUSINESS_SOCKET||process.env.FOUNDATION_AGENT_ROOT_CONTROL_FD||process.env.COMMANDER_AGENT_ROOT_SCOPE)
      throw Error('agent_authority_leaked');
    return {verified:businessReadback?.verified===true,evidence:businessReadback?.evidence};
  }`;
  fs.writeFileSync(path.join(root,entry),script);
  const request={entry,profile:{cwd:root,files:{[entry]:sha(script)}},run:{},runDir:root,result:{},deadlineMs:Date.now()+4000};
  const evidence=[{ref:'authenticated-readback'}];
  assert.deepEqual(await runWorkflowVerifier({...request,businessReadback:{verified:true,evidence}}),{verified:true,evidence});
  assert.equal(await runWorkflowVerifier(request),undefined);
});

test('independent verifier process terminates at the fixed deadline even if it never yields',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'workflow-verify-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const entry='verify.mjs',source=`export function verifyWorkflowDelivery(){while(true){}}`;
  fs.writeFileSync(path.join(root,entry),source);
  const now=Date.now();
  const reply=await runWorkflowVerifier({entry,profile:{cwd:root,files:{[entry]:createHash('sha256').update(source).digest('hex')}},run:{},runDir:root,result:{},deadlineMs:now+400});
  assert.equal(reply,undefined);
  assert(Date.now()-now<3000);
});

test('native progress forwards separate identified tool receipts while Codex is still running',async t=>{
  const launch=fixture(t),events=[];
  launch.activityKeys=['prepare','inspect'];
  launch.onActivityProgress=event=>events.push(event);
  const progressCommand=step=>`printf 'FOUNDATION_ACTIVITY %s %s\\\\n' ${step}`;
  const cliShell=program=>`/bin/zsh -lc "${program}"`;
  const completedCommand=(command,aggregatedOutput,exitCode=0)=>({type:'commandExecution',status:exitCode?'failed':'completed',exitCode,command,aggregatedOutput});
  const lines=[
    {type:'agentMessage',text:'FOUNDATION_ACTIVITY start preflight'},
    completedCommand(cliShell(progressCommand('start unknown')), 'FOUNDATION_ACTIVITY start unknown\n'),
    completedCommand(cliShell(progressCommand('fail prepare')), 'FOUNDATION_ACTIVITY fail prepare\n',1),
    completedCommand(cliShell('adb shell uiautomator dump'), 'FOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`cat evidence.txt\n${progressCommand('start inspect')}`), 'FOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`date +%s; cat evidence.txt; ${progressCommand('start inspect')}`), '1796911967\nFOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(progressCommand('start inspect')), 'FOUNDATION_ACTIVITY start prepare\n'),
    completedCommand(cliShell(progressCommand('start prepare')), 'FOUNDATION_ACTIVITY start prepare\nFOUNDATION_ACTIVITY start inspect\n'),
    completedCommand(cliShell(`date +%s\n${progressCommand('start prepare')}`), '1796911967\nFOUNDATION_ACTIVITY start prepare\n'),
    completedCommand(cliShell(`date +%s; ${progressCommand('delivered prepare')}`), '1796911968\nFOUNDATION_ACTIVITY delivered prepare\n'),
    completedCommand(cliShell(progressCommand('start inspect')), 'FOUNDATION_ACTIVITY start inspect\n'),
  ];
  const native=nativeFixture(`
    const lines=${JSON.stringify(lines)}.map((item,id)=>({...item,id:String(id),cwd:thread.cwd,commandActions:[]}));
    notify('item/completed',{threadId:require('node:crypto').randomUUID(),turnId,item:lines.at(-1)});
    notify('item/started',{turnId,item:lines.at(-1)});
    const payload=lines.map(item=>JSON.stringify({method:'item/completed',params:{threadId,turnId,item}})+'\\n').join('');
    process.stdout.write(payload.slice(0,payload.length-46));
    setTimeout(()=>process.stdout.write(payload.slice(-46)),5);
    setTimeout(finishTurn,300);
  `);
  let ended=false;
  const completed=runCodexWorkflowParent(launch,native).then(()=>{ended=true;});
  for(let attempt=0;attempt<200&&events.length<3&&!ended;attempt++)
    await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(ended,false);
  assert.deepEqual(events,[{id:'prepare',action:'start'},{id:'prepare',action:'delivered'},{id:'inspect',action:'start'}]);
  await completed;
  assert.equal(native.invocations[0].options.env.CECELIA_INTERNAL_TOKEN,undefined);
  assert.deepEqual(native.invocations[0].options.stdio,['pipe','pipe','pipe']);
});

test('按本单主档案和步骤覆盖生成原生角色，未指定的步骤继承子模型',async t=>{
  const launch=fixture(t);
  launch.activityKeys=['collect','check','report'];
  launch.agentSelection={
    workflow:'sample',agent:'general',review_instructions:'关注重试。',activities:{check:'analyst'},catalog_sha256:'5'.repeat(64),
    agents:{
      general:{model:'lead',default_subagent_model:'child',max_threads:4,instructions:'通用档案'},
      analyst:{model:'review',default_subagent_model:'unused',max_threads:3,instructions:'核实 "结果"\n[tools]\nother=true'},
    },
  };
  const native=nativeFixture(`
    fs.writeFileSync('prompt.txt',goal.objective);
    finishTurn();
  `);
  await runCodexWorkflowParent(launch,native);
  const {args,options}=native.invocations[0];
  assert(args.includes('model="lead"'));
  assert(args.includes('agents.default_subagent_model="child"'));
  assert(args.includes('agents.max_threads=4'));
  assert(!args.some(value=>value.startsWith('developer_instructions=')||value.includes('通用档案')));
  const prompt=fs.readFileSync(path.join(options.cwd,'prompt.txt'),'utf8');
  assert.match(prompt,/通用档案/);
  assert.match(prompt,/关注重试。/);
  assert.match(prompt,/spawn_agent.*fork_turns=none.*agent_type/);
  assert.match(prompt,/wait_agent.*交件.*租约.*截止/);
  const map=JSON.parse(prompt.match(/Activity → agent_type：(\{.*\})/)[1]);
  assert.equal(map.collect,map.report);
  assert.notEqual(map.collect,map.check);
  for(const [activity,model,agent] of [['collect','child','general'],['check','review','analyst']]){
    const option=args.find(arg=>arg.startsWith('agents.'+map[activity]+'='));
    const file=JSON.parse(option.match(/config_file=("[^"]+")/)[1]);
    assert.equal(path.dirname(file),path.resolve(options.cwd,'../roles'));
    assert.equal(fs.statSync(file).mode&0o777,0o400);
    assert.equal(fs.readFileSync(file,'utf8'),
      'model="'+model+'"\ndeveloper_instructions='+JSON.stringify(launch.agentSelection.agents[agent].instructions)+'\n');
  }
});

test('角色缺失时在启动 Codex 前明确失败',async t=>{
  const launch=fixture(t),native=nativeFixture();
  launch.activityKeys=['collect'];
  launch.agentSelection={workflow:'sample',agent:'missing',activities:{},agents:{},catalog_sha256:'5'.repeat(64)};
  await assert.rejects(runCodexWorkflowParent(launch,native));
  assert.equal(native.invocations.length,0);
});

test('按本单已绑定线程采集原生会话，累计用量不重复相加，缺失不填零',async t=>{
  const launch=fixture(t),child=randomUUID(),retry=randomUUID();
  launch.activityKeys=['audit'];
  const progress=[];
  launch.onActivityProgress=event=>progress.push(event);
  const native=nativeFixture(`
    const usage=(id,inputTokens)=>notify('thread/tokenUsage/updated',{
      threadId:id,turnId,tokenUsage:{last:{inputTokens:9},total:{
        inputTokens,outputTokens:8,cachedInputTokens:4,reasoningOutputTokens:3}}});
    const bind=(agentThreadId,agentPath,model)=>notify('item/completed',{turnId,item:{
      id:agentThreadId,type:'subAgentActivity',kind:'started',agentThreadId,agentPath,model}});
    usage('${randomUUID()}',500);
    bind('${randomUUID()}','/root/unregistered','fixture-foreign');
    bind('${child}','/root/audit','fixture-child');
    usage('${child}',40);
    usage('${child}',100);
    notify('turn/completed',{threadId:'${child}',turn:{id:turnId,status:'completed',
      startedAt:1760000001,completedAt:1760000005,items:[]}});
    bind('${retry}','/root/audit',null);
    notify('turn/completed',{threadId:'${retry}',turn:{id:turnId,status:'interrupted',
      startedAt:1760000006,completedAt:1760000007,items:[]}});
    usage(threadId,200);
    goal.status='complete';
    notify('turn/completed',{turn:{id:turnId,status:'completed',
      startedAt:1760000000,completedAt:1760000008,items:[]}});
  `);
  const receipt=await runCodexWorkflowParent(launch,native);
  // 即便没有单独的 start 回执，真实线程也应只报一次开始。重试及外部线程不伪造交付。
  assert.deepEqual(progress,[{action:'start',id:'audit'}]);
  const iso=s=>new Date(s*1000).toISOString();
  assert.deepEqual(receipt.agent_sessions,[
    {thread_id:'92abf594-b928-4275-b0aa-e6673f5e65e3',activity_id:null,model:'fixture-parent',
      started_at:iso(1760000000),ended_at:iso(1760000008),status:'completed',
      tokens_in:200,tokens_out:8,cached_tokens:4},
    {thread_id:child,activity_id:'audit',model:'fixture-child',started_at:iso(1760000001),
      ended_at:iso(1760000005),status:'completed',tokens_in:100,tokens_out:8,cached_tokens:4},
    {thread_id:retry,activity_id:'audit',model:null,started_at:iso(1760000006),
      ended_at:iso(1760000007),status:'aborted',tokens_in:null,tokens_out:null,cached_tokens:null},
  ]);
});

test('重试独立记账，活动键优先于重试后缀，不串入其他层级或相似名称',async t=>{
  const launch=fixture(t);
  launch.activityKeys=['audit','audit__retry_2'];
  launch.onActivityProgress=()=>{};
  const native=nativeFixture(`
    for(const name of ['audit','audit__retry_2','audit__retry_3','audit__retry_4',
      'audit__retry_2__retry_2','audit/review','audit__retry_2_x','foreign__retry_2']){
      const id=require('node:crypto').randomUUID();
      notify('item/completed',{turnId,item:{id,type:'subAgentActivity',kind:'started',
        agentThreadId:id,agentPath:'/root/'+name,model:'fixture-child'}});
    }
    fs.writeFileSync('prompt.txt',goal.objective);
    finishTurn();
  `);
  const receipt=await runCodexWorkflowParent(launch,native);
  assert.deepEqual(receipt.agent_sessions.map(row=>row.activity_id),
    [null,'audit','audit__retry_2','audit','audit','audit__retry_2']);
  const prompt=fs.readFileSync(path.join(native.invocations[0].options.cwd,'prompt.txt'),'utf8');
  assert.match(prompt,/task_name.*__retry_/);
});

test('恢复时目标已完成但未收到轮次终态，保留已知用量与开始时间',async t=>{
  const launch=fixture(t);
  const native=nativeFixture(`
    notify('turn/started',{turn:{id:turnId,status:'inProgress',startedAt:1760000000,items:[]}});
    notify('thread/tokenUsage/updated',{turnId,tokenUsage:{total:{
      inputTokens:20,outputTokens:5,cachedInputTokens:4}}});
    fs.writeFileSync('goal.json',JSON.stringify({...goal,status:'complete'}));
    setTimeout(()=>process.exit(1),20);
  `);
  const receipt=await runCodexWorkflowParent(launch,native);
  assert.equal(native.invocations.length,2);
  assert.deepEqual(receipt.agent_sessions,[{
    thread_id:'92abf594-b928-4275-b0aa-e6673f5e65e3',activity_id:null,model:'fixture-parent',
    started_at:new Date(1760000000000).toISOString(),ended_at:null,status:'unknown',
    tokens_in:20,tokens_out:5,cached_tokens:4,
  }]);
});

test('主 Agent 单独收到历史统计和复盘格式，复盘与业务输入及交付相互独立',async t=>{
  const launch=fixture(t);
  launch.activityKeys=['read'];
  const stats={sample_size:4,versions:[]};
  launch.input.__run_insights=stats;
  const review={task_id:launch.taskId,run_id:launch.runId,goal_met:true,
    issues:[{activity_id:'read',category:'data',recovered:true,lesson:'切换数据源完成复核'}],suggestion:'增加空输入验证'};
  const native=nativeFixture(`
    fs.writeFileSync('prompt.txt',goal.objective);
    fs.writeFileSync('run-review.json',JSON.stringify(${JSON.stringify(review)}));
    finishTurn();
  `);
  const result=await runCodexWorkflowParent(launch,native);
  const workspace=native.invocations[0].options.cwd;
  const prompt=fs.readFileSync(path.join(workspace,'prompt.txt'),'utf8');
  assert.match(prompt,/run-review\.json/);
  assert.match(prompt,/run_insights/);
  const frozen=JSON.parse(fs.readFileSync(path.join(workspace,'../frozen/workflow-run-input.json')));
  assert.deepEqual(frozen.run_insights,stats);
  assert.deepEqual(frozen.input,{sample:'fixture'});
  assert.deepEqual(launch.input.__run_insights,stats);
  assert.deepEqual(result.run_review,review);
  assert.equal(result.workflow_result,undefined);
});

test('复盘仅接受本轮受限文件，软硬链接、目录、畸形和越界内容均不参与交付',async t=>{
  const launch=fixture(t);
  const workspace=path.join(launch.runDir,'workflow-agent','workspace');
  fs.mkdirSync(workspace,{recursive:true});
  const file=path.join(workspace,'run-review.json');
  const other=path.join(launch.runDir,'outside.json');
  const job={task_id:launch.taskId,run_id:launch.runId,contract:{activities:[]}};
  const review={task_id:job.task_id,run_id:job.run_id,goal_met:false,issues:[],suggestion:'完善验证'};
  fs.writeFileSync(other,JSON.stringify(review));
  const read=()=>readRunReview(launch.runDir,job);
  assert.equal(read(),null);
  for (const make of [()=>fs.symlinkSync(other,file),()=>fs.linkSync(other,file),()=>fs.mkdirSync(file),
    ...['{',JSON.stringify(review)+' '.repeat(32769),JSON.stringify({...review,run_id:randomUUID()}),
      JSON.stringify({...review,suggestion:'密码=不可入库'})].map(data=>()=>fs.writeFileSync(file,data))]) {
    make();
    assert.equal(read(),null);
    fs.rmSync(file,{recursive:true});
  }
  fs.writeFileSync(file,JSON.stringify(review));
  assert.deepEqual(read(),review);
});

test('原生目标继续使用原线程核实未达标回执，不再启动一次任务',async t=>{
  const launch=fixture(t);
  const native=nativeFixture(`
    const ids={task_id:'${launch.taskId}',run_id:'${launch.runId}'};
    fs.writeFileSync('workflow-result.json',JSON.stringify({...ids,status:'needs_review'}));
    fs.writeFileSync('run-review.json',JSON.stringify({...ids,goal_met:false,issues:[],suggestion:''}));
    notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
    process.stdin.on('end',()=>process.exit(0));
    setTimeout(()=>{
      fs.writeFileSync('workflow-result.json',JSON.stringify({...ids,status:'completed'}));
      finishTurn();
    },250);
  `);
  await runCodexWorkflowParent(launch,native);
  assert.equal(native.invocations.length,1);
  assert.equal(readWorkflowResult(launch.runDir).status,'completed');
  const requests=fs.readFileSync(path.join(native.invocations[0].options.cwd,'requests.jsonl'),'utf8');
  assert.deepEqual(requests.trim().split('\n').map(line=>JSON.parse(line).method),
    ['initialize','initialized','thread/start','thread/goal/set','thread/goal/get','thread/goal/get']);
});
