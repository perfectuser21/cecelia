import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {workflowSession} from '../workflow-app-server.mjs';

function run(t, threadId, workspace, prompt='读取本单 Skill',businessDeadlineMs=Date.now()+60000) {
  workspace ??=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-session-'));
  workspace=fs.realpathSync(workspace);
  t.after(()=>fs.rmSync(workspace,{force:true,recursive:true}));
  const sent=[], saved=[], terminal=[];
  const receive=workflowSession({
    taskId:'task',runId:'run',businessDeadlineMs,workspace, prompt, threadId, send:m=>sent.push(m), onThread:id=>saved.push(id),
    finish:()=>terminal.push('finished'), fail:code=>terminal.push(code)
  });
  function reply(method,result) {
    const req=sent.shift();
    assert.equal(req?.method,method);
    receive({id:req.id,result});
  }
  reply('initialize',{});
  assert.equal(sent.shift().method,'initialized');
  const thread={id:'original',cwd:workspace,ephemeral:false};
  if (!threadId) reply('thread/start',{thread});
  const goal={threadId:thread.id,status:'active',objective:sent[0]?.params.objective};
  const done=(id='original',status='completed')=>receive({method:'turn/completed',params:{threadId:id,turn:{id:'turn',status}}});
  return {sent, saved, terminal, receive, reply, goal, thread, workspace, done};
}

test('设置目标只启动一轮，子线程回执不能结束主线程，未完成目标继续',t=>{
  const r=run(t);
  assert.deepEqual(r.saved,['original']);
  r.reply('thread/goal/set',{goal:r.goal});
  r.done('child');
  assert.deepEqual(r.sent,[]);
  r.done();
  r.reply('thread/goal/get',{goal:r.goal});
  assert.deepEqual(r.terminal,[]);
  assert.deepEqual(r.sent,[]);
  r.done();
  r.reply('thread/goal/get',{goal:{...r.goal,status:'complete'}});
  assert.deepEqual(r.terminal,['finished']);
});

test('恢复前核对原目标，禁止向错误任务派单',t=>{
  const r=run(t,'original');
  r.reply('thread/goal/get',{goal:{...r.goal,objective:'另一单'}});
  assert.deepEqual(r.terminal,['workflow_parent_goal_mismatch']);
  assert.deepEqual(r.sent,[]);
});

test('同一活跃目标恢复，不重复下达执行指令',t=>{
  const original=run(t);
  const r=run(t,'original',original.workspace);
  r.reply('thread/goal/get',{goal:original.goal});
  r.reply('thread/resume',{thread:r.thread});
  assert.deepEqual(r.sent,[]);
  r.done();
  r.reply('thread/goal/get',{goal:{...original.goal,status:'blocked'}});
  assert.deepEqual(r.terminal,['finished']);
});

test('中断前已有终态文件时，留给宿主核验，不再唤醒执行',t=>{
  const original=run(t);
  fs.writeFileSync(path.join(original.workspace,'workflow-result.json'),'{}');
  const r=run(t,'original',original.workspace);
  r.reply('thread/goal/get',{goal:original.goal});
  assert.deepEqual(r.terminal,['finished']);
  assert.deepEqual(r.sent,[]);
});

test('子 Agent 请求不能自动批准，失败轮次不能作为成功结果',t=>{
  const r=run(t);
  r.reply('thread/goal/set',{goal:r.goal});
  r.receive({id:41,method:'item/commandExecution/requestApproval',params:{threadId:'child'}});
  const response=r.sent.shift();
  assert.equal(response.id,41);
  assert.notEqual(response.result?.decision,'accept');
  r.done('original','failed');
  assert.deepEqual(r.terminal,['workflow_parent_turn_failed']);
});

test('主动暂停和用量耗尽的目标保持停止',t=>{
  const original=run(t);
  for(const status of ['paused','usageLimited','budgetLimited']){
    const r=run(t,'original',original.workspace);
    r.reply('thread/goal/get',{goal:{...original.goal,status}});
    assert.deepEqual(r.sent,[]);
    assert.deepEqual(r.terminal,[status==='paused'?'workflow_parent_goal_paused':'workflow_parent_goal_unavailable']);
  }
});

test('超过原生目标长度上限的完整指令保存在本单，恢复时检查是否漂移',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-long-prompt-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const workspace=path.join(root,'workspace');
  fs.mkdirSync(workspace);
  const prompt='主 Agent 档案'.repeat(500);
  const original=run(t,undefined,workspace,prompt);
  const file=path.join(root,'workflow-owner-prompt.txt');
  assert.equal(fs.readFileSync(file,'utf8'),prompt);
  assert.ok([...original.goal.objective].length<=4000);
  assert.ok(original.goal.objective.includes(file));
  assert.match(original.goal.objective,/分段读完.*截断.*补读/);
  fs.unlinkSync(file);
  fs.writeFileSync(file,prompt.replace('主','副'));
  assert.throws(()=>run(t,'original',workspace,prompt),/workflow_parent_prompt_drift/);
});

test('活跃目标未达标时原线程继续核实，不二次激活，只有终态才结束',t=>{
  for(const status of ['needs_review','failed']){
    const r=run(t);
    r.reply('thread/goal/set',{goal:r.goal});
    const owner={task_id:'task',run_id:'run'};
    fs.writeFileSync(path.join(r.workspace,'run-review.json'),JSON.stringify({...owner,goal_met:false}));
    const file=path.join(r.workspace,'workflow-result.json');
    fs.writeFileSync(file,JSON.stringify({...owner,status}));
    r.done();
    r.reply('thread/goal/get',{goal:r.goal});
    assert.deepEqual(r.terminal,[]);
    assert.deepEqual(r.sent,[]);
    assert.match(r.goal.objective,/硬性阻碍/);
    if(status==='failed')fs.writeFileSync(file,JSON.stringify({...owner,status:'completed'}));
    r.done();
    r.reply('thread/goal/get',{goal:{...r.goal,status:status==='failed'?'active':'blocked'}});
    assert.deepEqual(r.terminal,['finished']);
  }
});

test('业务到期、归属异常和重启均不重放待复核回执',t=>{
  for(const reason of ['expired','foreign','restart']){
    const r=run(t,undefined,undefined,undefined,reason==='expired'?1:Date.now()+60000);
    r.reply('thread/goal/set',{goal:r.goal});
    fs.writeFileSync(path.join(r.workspace,'workflow-result.json'),JSON.stringify({
      task_id:'task',run_id:reason==='foreign'?'other':'run',status:'needs_review'
    }));
    const session=reason==='restart'?run(t,'original',r.workspace):r;
    if(session===r)r.done();
    session.reply('thread/goal/get',{goal:r.goal});
    assert.deepEqual(session.terminal,['finished']);
    assert.deepEqual(session.sent,[]);
  }
});

test('首次激活回复与回执的先后顺序不影响首轮子活动接收',t=>{
  for(const early of [true,false]){
    for(const status of ['completed','needs_review','failed']){
      const r=run(t);
      const write=()=>fs.writeFileSync(path.join(r.workspace,'workflow-result.json'),
        JSON.stringify({task_id:'task',run_id:'run',status}));
      if(early)write();
      r.reply('thread/goal/set',{goal:r.goal});
      if(!early)write();
      r.done('child');
      assert.deepEqual(r.terminal,[]);
      assert.deepEqual(r.sent,[]);
      r.done();
      r.reply('thread/goal/get',{goal:r.goal});
      assert.deepEqual(r.terminal,status==='completed'?['finished']:[]);
      assert.deepEqual(r.sent,[]);
    }
  }
});

test('首次设目标前已有回执不得再次激活',t=>{
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-previous-'));
  fs.writeFileSync(path.join(workspace,'workflow-result.json'),JSON.stringify({
    task_id:'task',run_id:'run',status:'needs_review'
  }));
  const r=run(t,undefined,workspace);
  assert.deepEqual(r.sent,[]);
  assert.deepEqual(r.terminal,['finished']);
});

test('首次应答前写入的回执在父轮结束时核验归属、时限和状态',t=>{
  for(const reason of ['early','foreign','expired','completed']){
    const r=run(t,undefined,undefined,undefined,reason==='expired'?1:Date.now()+60000);
    fs.writeFileSync(path.join(r.workspace,'workflow-result.json'),JSON.stringify({
      task_id:'task',run_id:reason==='foreign'?'other':'run',status:reason==='completed'?'completed':'needs_review'
    }));
    r.reply('thread/goal/set',{goal:r.goal});
    assert.deepEqual(r.terminal,[]);
    r.done();
    r.reply('thread/goal/get',{goal:r.goal});
    assert.deepEqual(r.terminal,reason==='early'?[]:['finished']);
    assert.deepEqual(r.sent,[]);
    if(reason==='early'){
      r.done();
      r.reply('thread/goal/get',{goal:{...r.goal,status:'complete'}});
      assert.deepEqual(r.terminal,['finished']);
    }
  }
});
