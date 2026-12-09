import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {createDelegatedHostToolAuthority} from '../delegated-host-tool-bridge.mjs';
import {frozenNodeCommand} from '../../../src/orchestrator/__tests__/fixtures/frozen-node-command.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-workflow-parent-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const sourceDir = path.join(root, 'source');
  fs.mkdirSync(sourceDir, {mode:0o700});
  const runDir = path.join(root, 'run');
  fs.mkdirSync(runDir, {mode:0o700});
  const home = path.join(root, 'auth');
  fs.mkdirSync(home, {mode:0o700});
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({auth_mode:'apikey', OPENAI_API_KEY:'test-value-never-projects'}), {mode:0o600});
  function pin(file, content) {
    const dest = path.join(sourceDir, file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.writeFileSync(dest, content);
    return {path:file, sha256:sha(content)};
  }
  const workflowSkill = pin('workflow/SKILL.md', '# Workflow Skill fixture');
  const activities = [
    {key:'first', skill:pin('activity-a/SKILL.md', '# Activity A fixture')},
    {key:'second', skill:pin('activity-b/SKILL.md', '# Activity B fixture')},
  ];
  const supportFiles = [pin('workflow/references/methods.json', '{"first":"activity-a","second":"activity-b"}')];
  return {sourceDir, runDir, workflowSkill, activities, supportFiles, input:{item:'value'},
    taskId:'00000000-0000-4000-8000-000000000001', runId:'00000000-0000-4000-8000-000000000002',
    deadlineMs:Date.now()+10000, codexAuth:{mode:'api-only',home},
    codex:{command:process.execPath, command_sha256:sha(fs.readFileSync(process.execPath))}};
}
function fake(output) {
  const calls = [];
  function spawnProcess(command, args, options) {
    calls.push({command,args,options});
    return spawn(process.execPath, ['-e', output], options);
  }
  return {calls,spawnProcess};
}

test('only one Codex process receives the pinned Workflow Skill and reads its own delegation checklist', async t => {
  const launch = fixture(t), events = [];
  const native = fake(`
    const fs = require('node:fs');
    const path = require('node:path');
    const lines = require('node:readline').createInterface({input:process.stdin});
    const send = value => console.log(JSON.stringify(value));
    lines.on('line', line => {
      const rpc = JSON.parse(line);
      if (rpc.method === 'initialize') send({id:rpc.id,result:{}});
      if (rpc.method === 'thread/start') {
        fs.writeFileSync('thread-options.json', JSON.stringify(rpc.params));
        send({id:rpc.id,result:{thread:{id:'parent-id'}}});
      }
      if (rpc.method === 'turn/start') {
        fs.writeFileSync('captured-prompt.txt', rpc.params.input[0].text);
        send({id:rpc.id,result:{turn:{id:'turn-id'}}});
        const item = (threadId,turnId,item) => send({method:'item/completed',params:{threadId,turnId,item}});
        const read = (id,turn,file) => item(id,turn,{
          type:'commandExecution',status:'completed',exitCode:0,
          commandActions:[{type:'read',path:path.resolve('../frozen',file)}],
        });
        read('parent-id','turn-id','workflow/SKILL.md');
        for (const [key,letter] of [['first','a'],['second','b']]) {
          const childId='child-'+key, childTurn='turn-'+key;
          const sub = kind => item('parent-id','turn-id',{type:'subAgentActivity',kind,agentThreadId:childId,agentPath:'/root/'+key});
          sub('started');
          read(childId,childTurn,'activity-'+letter+'/SKILL.md');
          send({method:'turn/completed',params:{threadId:childId,turn:{id:childTurn,status:'completed'}}});
          sub('completed');
        }
        send({method:'item/completed',params:{threadId:'parent-id',turnId:'turn-id',item:{type:'agentMessage',phase:'final_answer',text:'not a business verdict'}}});
        send({method:'turn/completed',params:{threadId:'parent-id',turn:{id:'turn-id',status:'completed'}}});
      }
    });
  `);
  const result = await runCodexWorkflowParent({...launch,onEvent:event => events.push(event.method)}, native);
  assert.equal(native.calls.length, 1);
  const {args,options} = native.calls[0];
  assert(args.includes('app-server'));
  assert(args.includes('--stdio'));
  assert(args.includes('multi_agent_v2'));
  assert(!args.includes('danger-full-access'));
  assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.notEqual(options.env.CODEX_HOME,launch.codexAuth.home);
  const thread = JSON.parse(fs.readFileSync(path.join(options.cwd,'thread-options.json'),'utf8'));
  assert.equal(thread.ephemeral,true);
  assert.equal(thread.approvalPolicy,'never');
  assert.equal(thread.permissions,'workflow_parent');
  assert.deepEqual(thread.runtimeWorkspaceRoots,[options.cwd]);
  assert.equal(Object.hasOwn(thread,'dynamicTools'),false);
  assert(!args.includes('multi_agent_v2_dynamic_tools'));
  const prompt = fs.readFileSync(path.join(options.cwd,'captured-prompt.txt'),'utf8');
  assert.match(prompt,/spawn_agent/);
  assert.match(prompt,/fork_context=false/);
  assert.match(prompt,/Workflow Skill/);
  assert.match(prompt,/workflow\/SKILL\.md/);
  assert.match(prompt,/activity-a\/SKILL\.md/);
  assert.match(prompt,/activity-b\/SKILL\.md/);
  assert.doesNotMatch(prompt,/test-value-never-projects|Activity A fixture|Workflow Skill fixture/);
  assert.equal(events.filter(method=>method==='item/completed').length,8);
  assert.equal(events.filter(method=>method==='turn/completed').length,3);
  assert.equal(result.parentThreadId,'parent-id');
  assert.equal(result.parentTurnId,'turn-id');
  assert.deepEqual(result.activities.map(item=>item.key),['first','second']);
  assert.equal(result.delegation.workflowSkillRead,true);
  assert.deepEqual(result.delegation.activities.map(item=>item.threadId),['child-first','child-second']);
  assert.equal(fs.readFileSync(result.outputPath,'utf8'),'not a business verdict');
  assert.equal(fs.readFileSync(result.transcriptPath,'utf8').trim().split('\n').length,14);
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_already_started/);
  assert.equal(native.calls.length,1);
});

test('drift, ineligible links and forbidden CLI overrides never start Codex', async t => {
  const launch=fixture(t), native=fake('process.exit(0)');
  const bad=structuredClone(launch);
  bad.workflowSkill.sha256='0'.repeat(64);
  await assert.rejects(runCodexWorkflowParent(bad,native),/workflow_parent_skill_drift/);
  bad.workflowSkill=launch.workflowSkill;
  fs.renameSync(path.join(launch.sourceDir,'workflow'),path.join(launch.sourceDir,'moved'));
  fs.symlinkSync('moved',path.join(launch.sourceDir,'workflow'));
  await assert.rejects(runCodexWorkflowParent(bad,native),/workflow_parent_skill_path/);
  fs.unlinkSync(path.join(launch.sourceDir,'workflow'));
  fs.renameSync(path.join(launch.sourceDir,'moved'),path.join(launch.sourceDir,'workflow'));
  bad.codex.args=['--approve-and-run'];
  await assert.rejects(runCodexWorkflowParent(bad,native),/codex_auth_override_rejected/);
  assert.equal(native.calls.length,0);
});

test('code 0 without a native terminal turn is a failed launch receipt', async t => {
  const launch=fixture(t), native=fake(`
    console.log(JSON.stringify({id:1,result:{}}));
  `);
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_native_incomplete|workflow_parent_input_delivery_failed/);
  assert.equal(native.calls.length,1);
});

test('deadline stops the one launched process rather than dispatching it again', async t => {
  const launch=fixture(t), native=fake('setInterval(()=>{},1000)');
  launch.deadlineMs=Date.now()+200;
  await assert.rejects(runCodexWorkflowParent(launch,native),/workflow_parent_deadline/);
  assert.equal(native.calls.length,1);
});

test('completed turn with a model-authored claim and no native delegation cannot qualify', async t => {
  const launch=fixture(t);
  const native=fake(`
    const lines = require('node:readline').createInterface({input:process.stdin});
    const send = item => console.log(JSON.stringify(item));
    lines.on('line', line => {
      const rpc=JSON.parse(line);
      if (rpc.method==='initialize') send({id:1,result:{}});
      if (rpc.method==='thread/start') send({id:2,result:{thread:{id:'parent-id'}}});
      if (rpc.method==='turn/start') {
        send({id:3,result:{turn:{id:'turn-id'}}});
        send({method:'item/completed',params:{threadId:'parent-id',turnId:'turn-id',item:{type:'agentMessage',phase:'final_answer',text:'called both children'}}});
        send({method:'turn/completed',params:{threadId:'parent-id',turn:{id:'turn-id',status:'completed'}}});
      }
    });
  `);
  await assert.rejects(runCodexWorkflowParent(launch,native),{code:'workflow_delegation_incomplete'});
});

function fakeToolRun(mode) {
  return fake(`
    const mode = ${JSON.stringify(mode)};
    const path = require('node:path');
    const fs = require('node:fs');
    const lines = require('node:readline').createInterface({input:process.stdin});
    const send = item => console.log(JSON.stringify(item));
    const notice = (method,params) => send({method,params});
    const output = (threadId,turnId,item) => notice('item/completed',{threadId,turnId,item});
    const read = (threadId,turnId,file) => output(threadId,turnId,
      {type:'commandExecution',status:'completed',exitCode:0,commandActions:[{type:'read',path:path.resolve('../frozen',file)}]});
    const sub = kind => output('parent-id','turn-id',{type:'subAgentActivity',kind,agentThreadId:'child-id',agentPath:'/root/first'});
    const params = {threadId:'child-id',turnId:'child-turn',callId:'native-call',namespace:'workflow_tools',
      tool:'read_fixture',arguments:mode==='host'?{kind:'read',args:['marker']}:{field:'trusted'},
      ...(mode==='image'?{}:{supportedResultFormat:'structuredContent'})};
    const actually = mode==='parent' ? {...params,threadId:'parent-id',turnId:'turn-id'} : params;
    function finish() {
      if (mode==='no-read') read('child-id','child-turn','activity-a/SKILL.md');
      notice('turn/completed',{threadId:'child-id',turn:{id:'child-turn',status:'completed'}});
      sub('completed');
      output('parent-id','turn-id',{type:'agentMessage',phase:'final_answer',text:'proof follows native events'});
      notice('turn/completed',{threadId:'parent-id',turn:{id:'turn-id',status:'completed'}});
    }
    const responses=[];
    lines.on('line', line => {
      const rpc=JSON.parse(line);
      if (rpc.method==='initialize') send({id:rpc.id,result:{}});
      if (rpc.method==='thread/start') {
        fs.writeFileSync('tool-specs.json',JSON.stringify(rpc.params.dynamicTools));
        send({id:rpc.id,result:{thread:{id:'parent-id'}}});
      }
      if (rpc.method==='turn/start') {
        send({id:rpc.id,result:{turn:{id:'turn-id'}}});
        read('parent-id','turn-id','workflow/SKILL.md');sub('started');
        notice('turn/started',{threadId:'child-id',turn:{id:'child-turn'}});
        if (mode!=='no-read') read('child-id','child-turn','activity-a/SKILL.md');
        notice('item/started',{threadId:actually.threadId,turnId:actually.turnId,
          item:{type:'dynamicToolCall',id:params.callId,status:'inProgress',namespace:params.namespace,
            tool:params.tool,arguments:params.arguments}});
        send({id:10,method:'item/tool/call',params:mode==='forged'
          ? {...actually,arguments:{field:'changed'}} : actually});
      }
      if (rpc.id===10 && 'result' in rpc) {
        responses.push(rpc.result);
        if (mode==='replay') send({id:11,method:'item/tool/call',params});
        else {fs.writeFileSync('tool-replies.json',JSON.stringify(responses));finish();}
      }
      if (rpc.id===11 && 'result' in rpc) {
        responses.push(rpc.result);fs.writeFileSync('tool-replies.json',JSON.stringify(responses));finish();
      }
    });
  `);
}

for (const mode of ['positive','parent','no-read','forged','replay']) {
  test(`native scoped tool callback is checked by the launcher (${mode})`, async t => {
    const launch=fixture(t), native=fakeToolRun(mode), invocations=[];
    const toolAuthority={
      namespace:'workflow_tools',description:'Fixture capability',
      tools:[{name:'read_fixture',description:'Read fixture data',inputSchema:{type:'object'}}],
      activities:[{key:'first',tools:['read_fixture']}],
      executeAuthorizedTool:async (grant,{signal}) => {
        assert.equal(signal.aborted,false);
        invocations.push(grant);
        return {success:true,structuredContent:{received:grant.arguments.field}};
      },
    };
    const result=await runCodexWorkflowParent({...launch,activities:launch.activities.slice(0,1),toolAuthority},native);
    const {cwd}=native.calls[0].options;
    const specs=JSON.parse(fs.readFileSync(path.join(cwd,'tool-specs.json'),'utf8'));
    assert.equal(specs.length,1);
    assert.equal(specs[0].type,'namespace');
    assert.equal(specs[0].name,'workflow_tools');
    assert.equal(specs[0].tools[0].type,'function');
    assert(native.calls[0].args.includes('multi_agent_v2_dynamic_tools'));
    const replies=JSON.parse(fs.readFileSync(path.join(cwd,'tool-replies.json'),'utf8'));
    const permitted=['positive','replay'].includes(mode);
    assert.equal(invocations.length,permitted?1:0);
    assert.equal(result.delegation.activities[0].threadId,'child-id');
    if (permitted) {
      assert.deepEqual(replies[0],{success:true,structuredContent:{received:'trusted'}});
      assert.equal(invocations[0].activityKey,'first');
      assert.equal(invocations[0].callId,'native-call');
    } else assert.equal(replies[0].success,false);
    if (mode==='replay') assert.equal(replies[1].success,false);
  });
}

test('abort drains the active tool before the launcher releases run ownership', async t => {
  const launch=fixture(t), native=fakeToolRun('positive'), controller=new AbortController();
  let calls=0, settled=false;
  const toolAuthority={
    namespace:'workflow_tools',description:'Fixture capability',
    tools:[{name:'read_fixture',description:'Read fixture data',inputSchema:{type:'object'}}],
    activities:[{key:'first',tools:['read_fixture']}],
    executeAuthorizedTool:(_grant,{signal}) => {
      calls++;
      return new Promise((_resolve,reject)=>{
        signal.addEventListener('abort',()=>{
          setTimeout(()=>{
            settled=true;
            reject(new Error('fixture stopped'));
          },150);
        },{once:true});
        controller.abort();
      });
    },
  };
  await assert.rejects(
    runCodexWorkflowParent({...launch,activities:launch.activities.slice(0,1),signal:controller.signal,toolAuthority},native),
    /workflow_parent_tool_stop_unconfirmed/,
  );
  assert.equal(calls,1);
  assert.equal(settled,true);
});

test('the pinned app-server legacy callback returns a child its verified PNG as vision input', async t => {
  const launch=fixture(t), native=fakeToolRun('image');
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=';
  const toolAuthority={
    namespace:'workflow_tools',description:'Fixture capability',
    tools:[{name:'read_fixture',description:'Read fixture data',inputSchema:{type:'object'}}],
    activities:[{key:'first',tools:['read_fixture']}],
    executeAuthorizedTool:async ()=>({
      success:true,structuredContent:{observed:true},image:{type:'image',mimeType:'image/png',data},
    }),
  };
  await runCodexWorkflowParent({...launch,activities:launch.activities.slice(0,1),toolAuthority},native);
  const replies=JSON.parse(fs.readFileSync(path.join(native.calls[0].options.cwd,'tool-replies.json'),'utf8'));
  assert.deepEqual(replies,[{success:true,contentItems:[
    {type:'inputText',text:'{"observed":true}'},
    {type:'inputImage',imageUrl:'data:image/png;base64,'+data},
  ]}]);
});

test('a native child can call the bound host and receive only its projected read result', async t => {
  const launch=fixture(t), native=fakeToolRun('host');
  const cwd=path.join(launch.runDir,'test-host');
  fs.mkdirSync(cwd,{mode:0o700});
  const source="console.log(JSON.stringify({visible:process.argv[4],private:'fixture-private'}));";
  fs.writeFileSync(path.join(cwd,'probe.mjs'),source);
  const identity={task_id:launch.taskId,run_id:launch.runId,action_id:'fixture-action',attempt:1};
  const inputFile=path.join(cwd,'activity-input.json');
  fs.writeFileSync(inputFile,JSON.stringify({identity,activity_key:'first'}));
  const toolAuthority=createDelegatedHostToolAuthority({
    namespace:'workflow_tools',description:'Read an isolated test marker',
    tools:[{name:'read_fixture',description:'Read the requested marker'}],
    activities:[{key:'first',tools:{read_fixture:['read']},host:{
      cwd,identity,inputFile,files:{'probe.mjs':sha(source)},
      directory:path.join(cwd,'journal'),deadlineMs:launch.deadlineMs,
      config:{...frozenNodeCommand(cwd),entry:'probe.mjs',timeout_ms:3000,kinds:['read'],response_paths:['visible']},
    }}],
  });
  await runCodexWorkflowParent({...launch,activities:launch.activities.slice(0,1),toolAuthority},native);
  const replies=JSON.parse(fs.readFileSync(path.join(native.calls[0].options.cwd,'tool-replies.json'),'utf8'));
  assert.deepEqual(replies,[{success:true,structuredContent:{
    state:'terminal',exit_code:0,output:{visible:'marker'},evidence_ref:'journal/native-'+sha('native-call')+'.json',
  }}]);
});
