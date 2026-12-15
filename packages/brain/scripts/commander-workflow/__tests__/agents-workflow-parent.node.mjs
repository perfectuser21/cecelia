import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {runAgentsWorkflowParent} from '../agents-workflow-parent.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-parent-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const sourceDir=path.join(root,'source'),runDir=path.join(root,'run');
  fs.mkdirSync(sourceDir,{mode:0o700});fs.mkdirSync(runDir,{mode:0o700});
  function pin(name,content) {
    const file=path.join(sourceDir,name);
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    fs.writeFileSync(file,content);
    return {path:name,sha256:hash(content)};
  }
  const run={task_id:randomUUID(),run_id:randomUUID(),contract:{activities:[{key:'work'}]}};
  return {sourceDir,runDir,run,workflowSkill:pin('flow/SKILL.md','follow the workflow'),supportFiles:[pin('child/SKILL.md','child instructions')],input:{value:'example'},deadlineMs:Date.now()+30000};
}

test('API parent loads frozen workflow and support, and transports identity-bound delivery',async t=>{
  const f=fixture(t),calls=[];
  const receipt={task_id:f.run.task_id,run_id:f.run.run_id,status:'completed',summary:'done',evidence:[{ref:'artifact:result'}],deliveries:[{activity_key:'work',outputs:{result:'done'}}]};
  const result=await runAgentsWorkflowParent(f,{invoke:async(options,skill)=>{calls.push({options,skill});return {text:JSON.stringify(receipt),cleanupStatus:'deleted'};}});
  assert.equal(result.exit_code,0);
  assert.deepEqual(result.workflow_result,receipt);
  assert.equal(calls.length,1);
  assert.equal(calls[0].options.cleanupDeadlineMs,f.deadlineMs);
  assert.match(calls[0].skill.files.find(file=>file.path==='SKILL.md').content,/flow\/SKILL\.md/);
  assert.equal(calls[0].skill.files.find(file=>file.path==='flow/SKILL.md').content,'follow the workflow');
  assert.equal(calls[0].skill.files.find(file=>file.path==='child/SKILL.md').content,'child instructions');
  assert.equal(path.posix.normalize(path.posix.join(path.posix.dirname('flow/SKILL.md'),'../child/SKILL.md')),'child/SKILL.md');
  assert.equal(fs.statSync(result.transcript_path).mode&0o077,0);
});

test('only the trusted caller can attach the bounded worker tool',async t=>{
  const f=fixture(t),workerTool={definition:{type:'function',name:'worker_tool'},invoke:async()=>({ok:true})};
  const receipt={task_id:f.run.task_id,run_id:f.run.run_id,status:'completed',summary:'done',evidence:[{ref:'artifact:result'}],deliveries:[{activity_key:'work',outputs:{result:'done'}}]};
  let observed;
  await runAgentsWorkflowParent({...f,workerTool},{invoke:async options=>{observed=options.workerTool;return {text:JSON.stringify(receipt),cleanupStatus:'deleted'};}});
  assert.equal(observed,workerTool);
});

test('rejects drift before starting the API',async t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.sourceDir,f.workflowSkill.path),'changed');
  let invoked=false;
  await assert.rejects(runAgentsWorkflowParent(f,{invoke:async()=>{invoked=true;}}),/drift/);
  assert.equal(invoked,false);
});

test('rejects an unconfirmed cleanup or a delivery for a different run',async t=>{
  const f=fixture(t),receipt={task_id:f.run.task_id,run_id:randomUUID(),status:'completed',summary:'done',evidence:[{ref:'artifact:result'}]};
  await assert.rejects(runAgentsWorkflowParent(f,{invoke:async()=>({text:JSON.stringify(receipt),cleanupStatus:'deleted'})}),/receipt/);
  const next=fixture(t);
  await assert.rejects(runAgentsWorkflowParent(next,{invoke:async()=>({text:'{}',cleanupStatus:'unconfirmed'})}),/cleanup/);
});

test('does not start a second API call for the same run directory',async t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.runDir,'workflow-agent'));
  let invoked=false;
  await assert.rejects(runAgentsWorkflowParent(f,{invoke:async()=>{invoked=true;}}),/already_started/);
  assert.equal(invoked,false);
});

test('rejects a symlink used as the private run directory',async t=>{
  const f=fixture(t),alias=path.join(path.dirname(f.runDir),'alias');
  fs.symlinkSync(f.runDir,alias);
  let invoked=false;
  await assert.rejects(runAgentsWorkflowParent({...f,runDir:alias},{invoke:async()=>{invoked=true;}}),/directory_invalid/);
  assert.equal(invoked,false);
});

test('does not start after the owner has cancelled the run',async t=>{
  const f=fixture(t),owner=new AbortController();owner.abort();
  let invoked=false;
  await assert.rejects(runAgentsWorkflowParent({...f,signal:owner.signal},{invoke:async()=>{invoked=true;}}),/aborted/);
  assert.equal(invoked,false);
});

test('rejects a cleanup deadline earlier than the execution deadline',async t=>{
  const f=fixture(t);let invoked=false;
  await assert.rejects(runAgentsWorkflowParent({...f,cleanupDeadlineMs:f.deadlineMs-1},{invoke:async()=>{invoked=true;}}),/request_invalid/);
  assert.equal(invoked,false);
});

test('does not commit delivery after ownership is cancelled during the API call',async t=>{
  const f=fixture(t),owner=new AbortController();
  const receipt={task_id:f.run.task_id,run_id:f.run.run_id,status:'completed',summary:'done',evidence:[{ref:'artifact:result'}]};
  await assert.rejects(runAgentsWorkflowParent({...f,signal:owner.signal},{invoke:async()=>{owner.abort();return {text:JSON.stringify(receipt),cleanupStatus:'deleted'};}}),/aborted/);
  assert.equal(fs.existsSync(path.join(f.runDir,'workflow-agent','api-result.json')),false);
});

test('API 复盘身份不符时保留业务回执，忽略模型自报的会话数据',async t=>{
  const f=fixture(t);
  const receipt={task_id:f.run.task_id,run_id:f.run.run_id,status:'completed',summary:'done',
    evidence:[{ref:'artifact:verified'}],deliveries:[{activity_key:'work',outputs:{value:'ok'}}]};
  const result=await runAgentsWorkflowParent({...f,model:'fixture-model'},{
    invoke:async()=>({sessionId:'opaque-session',cleanupStatus:'deleted',text:JSON.stringify({...receipt,
      run_review:{task_id:f.run.task_id,run_id:randomUUID(),goal_met:true,issues:[],suggestion:'不应写入'}})})});
  assert.deepEqual(result.workflow_result,receipt);
  assert.equal(result.run_review,undefined);
  assert.equal(result.agent_sessions.length,1);
  assert.equal(result.agent_sessions[0].model,'fixture-model');
  assert(!JSON.stringify(result).includes('opaque-session'));
  assert.deepEqual(JSON.parse(fs.readFileSync(result.transcript_path,'utf8')),receipt);
});
