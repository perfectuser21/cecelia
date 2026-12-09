import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {verifyNativeWorkflowDelegation} from '../native-workflow-delegation-evidence.mjs';

function fixture(t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'native-delegation-evidence-'));
  t.after(() => fs.rmSync(work, {recursive:true, force:true}));
  const original = path.join(work, 'original');
  fs.mkdirSync(original);
  for (const name of ['Workflow.md', 'ActivityAlpha.md', 'ActivityBeta.md']) {
    fs.writeFileSync(path.join(original, name), name);
  }
  const alias = path.join(work, 'alias');
  fs.symlinkSync(original, alias);
  const workflowSkillPath = path.join(alias, 'Workflow.md');
  const activities = [
    {key:'alpha', skillPath:path.join(alias, 'ActivityAlpha.md')},
    {key:'beta', skillPath:path.join(alias, 'ActivityBeta.md')},
  ];

  // Projected Codex 0.174.0 app-server notifications from the benign real run.
  const rootThreadId = '01a25a64-c8bb-7710-9c46-5be376a57d1a';
  const rootTurnId = '01a25a64-ca2f-78b3-b372-5714530bf17c';
  const alpha = '01a25a64-e2a8-7090-89cf-f100d4fa1549';
  const alphaTurn = '01a25a64-e2d1-72f3-bfd8-10beafa59d6e';
  const beta = '01a25a64-fd0a-7c23-9564-6b2a417717f4';
  const betaTurn = '01a25a64-fd2e-7cb0-8295-1fd9174d390b';
  const item = (threadId, turnId, item, method='item/completed') => ({method, params:{threadId, turnId, item}});
  const read = (threadId, turnId, filePath) => item(threadId, turnId, {
    type:'commandExecution', status:'completed', exitCode:0,
    commandActions:[{type:'read',path:fs.realpathSync(filePath)}],
  });
  const child = (kind, agentThreadId, name, method) => item(rootThreadId, rootTurnId, {
    type:'subAgentActivity', kind, agentThreadId, agentPath:`/root/${name}`,
  }, method);
  const turn = (threadId, id, status='completed') => ({
    method:'turn/completed', params:{threadId,turn:{id,status}},
  });
  const notifications = [
    read(rootThreadId,rootTurnId,workflowSkillPath),
    child('started',alpha,'alpha','item/started'),
    child('started',alpha,'alpha'),
    read(alpha,alphaTurn,activities[0].skillPath),
    child('completed',alpha,'alpha','item/started'),
    turn(alpha,alphaTurn),
    child('completed',alpha,'alpha'),
    child('started',beta,'beta','item/started'),
    child('started',beta,'beta'),
    read(beta,betaTurn,activities[1].skillPath),
    turn(beta,betaTurn),
    child('completed',beta,'beta'),
    turn(rootThreadId,rootTurnId),
  ];
  return {input:{rootThreadId,rootTurnId,workflowSkillPath,activities,notifications},
    alpha,beta,makeChild:child};
}

test('accepts a root Workflow read and two real sequential direct-child Skill reads', t => {
  const {input,alpha,beta}=fixture(t);
  assert.deepEqual(verifyNativeWorkflowDelegation(input), {
    rootThreadId:input.rootThreadId,rootTurnId:input.rootTurnId,
    workflowSkillRead:true,terminalStatus:'completed',
    activities:[{key:'alpha',threadId:alpha,skillRead:true},{key:'beta',threadId:beta,skillRead:true}],
  });
});

test('accepts the app-server reporting the parent completion marker before the child turn closes',t=>{
  const {input}=fixture(t);
  [input.notifications[5],input.notifications[6]]=[input.notifications[6],input.notifications[5]];
  assert.deepEqual(verifyNativeWorkflowDelegation(input).activities.map(({key})=>key),['alpha','beta']);
});

test('agent prose and apparent reads in command output do not prove a Workflow read', t => {
  const {input}=fixture(t);
  const event=input.notifications[0];
  const fabricated=JSON.stringify(event);
  event.params.item={type:'agentMessage',text:fabricated};
  const unrelated=structuredClone(event);
  unrelated.params.item={type:'commandExecution',status:'completed',exitCode:0,aggregatedOutput:fabricated,commandActions:[]};
  input.notifications.unshift(unrelated);
  assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_workflow_skill_unread'});
});

test('next child cannot start before the previous child completes', t => {
  const {input}=fixture(t);
  const earlySpawn=input.notifications.splice(8,1)[0];
  input.notifications.splice(6,0,earlySpawn);
  assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_child_order'});
});

test('checks Skill path, exit code and reported reader identity', async t => {
  for (const mode of ['wrongSkill','failedRead','wrongThread','wrongTurn']) {
    await t.test(mode, st => {
      const {input}=fixture(st);
      const event=input.notifications[3];
      if (mode==='wrongSkill') event.params.item.commandActions[0].path=fs.realpathSync(input.activities[1].skillPath);
      if (mode==='failedRead') event.params.item.exitCode=1;
      if (mode==='wrongThread') event.params.threadId='unrelated-thread';
      if (mode==='wrongTurn') event.params.turnId='unrelated-turn';
      assert.throws(()=>verifyNativeWorkflowDelegation(input), {
        code:mode==='wrongSkill'?'workflow_delegation_wrong_skill':'workflow_delegation_activity_skill_unread',
      });
    });
  }
});

test('rejects extra or repeated delegation, including nested descendants', async t => {
  for (const mode of ['repeated','extra','nested']) {
    await t.test(mode, st => {
      const {input,alpha,makeChild}=fixture(st);
      const extra=makeChild('started','extra-thread',mode==='nested'?'alpha/extra':mode==='repeated'?'alpha':'extra');
      if (mode==='nested') extra.params.threadId=alpha;
      input.notifications.splice(mode==='nested'?4:8,0,extra);
      assert.throws(()=>verifyNativeWorkflowDelegation(input), {
        code:mode==='nested'?'workflow_delegation_nested_child':'workflow_delegation_child_order',
      });
    });
  }
});

test('rejects a child start on a different root turn and rejects a failed child turn', async t => {
  await t.test('different root turn', st => {
    const {input}=fixture(st);
    input.notifications[2].params.turnId='unrelated-turn';
    assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_child_scope'});
  });
  await t.test('failed child', st => {
    const {input}=fixture(st);
    input.notifications[5].params.turn.status='failed';
    assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_child_turn_failed'});
  });
});

test('requires successful completion of the original root turn', async t => {
  await t.test('failed root', st => {
    const {input}=fixture(st);
    input.notifications.at(-1).params.turn.status='interrupted';
    assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_root_turn_failed'});
  });
  await t.test('only a different turn completed', st => {
    const {input}=fixture(st);
    input.notifications.at(-1).params.turn.id='unrelated-turn';
    assert.throws(()=>verifyNativeWorkflowDelegation(input), {code:'workflow_delegation_root_turn_missing'});
  });
});
