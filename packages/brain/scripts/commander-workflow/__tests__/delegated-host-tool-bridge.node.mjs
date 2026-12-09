import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { frozenNodeCommand } from '../../../src/orchestrator/__tests__/fixtures/frozen-node-command.js';
import { createWorkflowScopedToolAuthority } from '../workflow-scoped-tool-authority.mjs';
import { createDelegatedHostToolAuthority } from '../delegated-host-tool-bridge.mjs';
import { hostToolsAreQuiescent } from '../skill-tools-mcp.mjs';

const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG9sAAAAASUVORK5CYII=';

function fixture(t, { hang = false, image, assertOwnership } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delegated-host-tool-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const entry = 'registered.mjs';
  const output = image ? `const bytes = Buffer.from('${tinyPng}', 'base64');
    const directory = 'registered-evidence/' + identity.run_id + '/' + process.env.COMMANDER_ACTIVITY_KEY;
    const path = directory + '/fixture.png';
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    fs.writeFileSync(path, bytes, {mode: 0o600});
    const digest = ${image === 'tampered' ? "createHash('sha256').update('wrong').digest('hex')" : "createHash('sha256').update(bytes).digest('hex')"};
    console.log(JSON.stringify({ result: { image_ref: {path, sha256: digest, mime_type: 'image/png'} } }));`
    : `console.log(JSON.stringify({data: {value: args.at(0)}, secret: 'DO_NOT_RETURN'}));`;
  const source = `import fs from 'node:fs';
    import { createHash } from 'node:crypto';
    const [kind, action, ...args] = process.argv.slice(2);
    const { identity } = JSON.parse(fs.readFileSync(process.env.COMMANDER_ACTIVITY_INPUT_FILE, 'utf8'));
    fs.appendFileSync('effects', JSON.stringify({kind, action, args, activity: process.env.COMMANDER_ACTIVITY_KEY, identity}) + '\\n');
    ${hang ? 'setInterval(() => {}, 1000);' : output}`;
  fs.writeFileSync(path.join(cwd, entry), source);
  const identity = { task_id: 'fixture-task', run_id: 'fixture-run', action_id: 'fixture-action', attempt: 1 };
  const key = 'collect';
  const inputFile = path.join(cwd, 'activity-input.json');
  fs.writeFileSync(inputFile, JSON.stringify({ identity, activity_key: key }), {mode:0o600});
  const host = {
    config: { ...frozenNodeCommand(cwd), entry, kinds: ['read', 'hidden'], response_paths: image ? ['result.image_ref'] : ['data.value'], timeout_ms: 10000 },
    cwd, files: { [entry]: createHash('sha256').update(source).digest('hex') },
    identity, inputFile, registeredOnly: Boolean(image), directory: path.join(cwd, 'tool-journal'), deadlineMs: Date.now() + 30000,
  };
  const setup = {
    namespace: 'local_steps', description: 'Fixture host steps', tools: [{ name: 'probe', description: 'Read one local marker' }],
    activities: [{ key, host, tools: { probe: ['read'] } }, { key: 'cleanup', tools: {} }],
    assertOwnership,
  };
  const authority = createDelegatedHostToolAuthority(setup);
  const effectsFile = path.join(cwd, 'effects');
  const effects = () => fs.existsSync(effectsFile) ? fs.readFileSync(effectsFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const grant = { status: 'authorized', activityKey: key, threadId: 'child', turnId: 'child-turn', callId: 'native-call', tool: 'probe', arguments: { kind: 'read', args: ['marker'] } };
  return { cwd, setup, host, key, effects, grant, authority };
}

test('原生子 Agent 的精确授权进入真实宿主运行器，模型只收到投影字段', async t => {
  const { cwd, host, key, effects, grant, authority } = fixture(t);
  const workflowSkillPath = path.join(cwd, 'workflow.md');
  const skills = [workflowSkillPath, ...authority.activities.map(row => path.join(cwd, row.key + '.md'))];
  skills.forEach(file => fs.writeFileSync(file, 'fixture'));
  const gate = createWorkflowScopedToolAuthority({
    parentThreadId: 'parent', parentTurnId: 'root-turn', workflowSkillPath, serverName: authority.namespace,
    dynamicNamespace: authority.namespace,
    activities: authority.activities.map((row, index) => ({ ...row, skillPath: skills[index + 1] })),
  });
  const request = { ...grant, namespace: authority.namespace };
  assert.equal(gate.consumeDynamic(request).status, 'denied');
  const complete = (threadId, turnId, item) => gate.observe({ method: 'item/completed', params: { threadId, turnId, item } });
  const skillRead = file => ({ type: 'commandExecution', exitCode: 0, commandActions: [{ type: 'read', path: file }] });
  complete('parent', 'root-turn', skillRead(workflowSkillPath));
  complete('parent', 'root-turn', { type: 'subAgentActivity', kind: 'started', agentThreadId: grant.threadId, agentPath: '/root/' + key });
  gate.observe({ method: 'turn/started', params: { threadId: grant.threadId, turn: { id: grant.turnId } } });
  complete(grant.threadId, grant.turnId, skillRead(skills[1]));
  gate.observe({ method: 'item/started', params: { threadId: grant.threadId, turnId: grant.turnId, item: {
    type: 'dynamicToolCall', id: grant.callId, namespace: authority.namespace, tool: grant.tool, status: 'inProgress', arguments: grant.arguments,
  } } });
  assert.equal(gate.consumeDynamic({ ...request, arguments: { kind: 'read', args: ['tampered'] } }).status, 'denied');
  const authorized = gate.consumeDynamic(request);
  assert.deepEqual(authorized, grant);
  const result=await authority.executeAuthorizedTool(authorized);
  assert.equal(gate.consumeDynamic(request).status, 'denied');
  const [effect] = effects();
  assert.deepEqual(result,{
    success:true,structuredContent:{
      state:'terminal',exit_code:0,output:{'data.value':'marker'},evidence_ref:'tool-journal/'+effect.action+'.json',
    },
  });
  assert.deepEqual(effects(), [{ kind: 'read', action: effect.action, args: ['marker'], activity: key, identity: host.identity }]);
  assert.match(effect.action, /^native-[a-f0-9]{64}$/);
});

test('错误活动、越权操作、模型指定路径或身份时不启动真实运行器', async t => {
  const { authority, effects, grant, setup } = fixture(t);
  setup.activities[0].tools.probe.push('hidden');
  setup.activities[0].host.config.kinds.push('injected');
  for (const invalid of [
    { ...grant, status: 'denied' }, { ...grant, callId: '' }, { ...grant, tool: 'other' },
    { ...grant, activityKey: 'cleanup' }, { ...grant, activityKey: '__proto__' },
    ...[
      { kind: 'hidden' }, { kind: 'injected' }, { args: [0] }, { args: new Array(1) }, { args: ['a\x00b'] }, { args: Array(65).fill('a') },
      { directory: '/tmp/override' }, { identity: { task_id: 'wrong' } }, { command: '/bin/sh' },
      { inputFile: '/tmp/override' }, { credentials: 'fake' }, { action_name: 'evil' },
    ].map(overrides => ({ ...grant, arguments: { ...grant.arguments, ...overrides } })),
  ]) assert.equal((await authority.executeAuthorizedTool(invalid)).success, false);
  assert.deepEqual(effects(), []);
});

test('取消实际运行的调用保留未知结果，原调用不会重放', async t => {
  const { authority, effects, grant, host } = fixture(t, { hang: true });
  const controller = new AbortController();
  const running = authority.executeAuthorizedTool(grant, { signal: controller.signal });
  const checked = assert.rejects(running, /host_tool_unknown/);
  try {
    const until = Date.now() + 3000;
    while (effects().length === 0 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(effects().length, 1);
  } finally {
    controller.abort();
    await checked;
  }
  await assert.rejects(authority.executeAuthorizedTool(grant), /host_tool_unknown/);
  assert.equal(effects().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(host.directory, effects()[0].action + '.json'), 'utf8')).state, 'unknown');
});

test('每次有效调用在真实执行前复核归属，归属失效时没有新增效果', async t => {
  const checks = [];
  let live = true;
  const { authority, effects, grant, host } = fixture(t, {
    assertOwnership: async scope => {
      checks.push(scope);
      if (!live) throw Error('fixture_lease_lost');
    },
  });
  const signal = new AbortController().signal;
  const options = { signal, deadlineMs: host.deadlineMs };
  assert.equal((await authority.executeAuthorizedTool({ ...grant, tool: 'wrong' }, options)).success, false);
  assert.equal(checks.length, 0);
  assert.equal((await authority.executeAuthorizedTool(grant, options)).success, true);
  live = false;
  await assert.rejects(authority.executeAuthorizedTool({ ...grant, callId: 'native-next' }, options), /fixture_lease_lost/);
  assert.deepEqual(checks, [options, options].map(scope => ({ ...scope, activityKey: grant.activityKey })));
  assert.equal(effects().length, 1);
});

test('原生子 Agent 的业务数据回执进入既有独立验收目录',async t=>{
  const {cwd,host,setup,grant}=fixture(t);
  const authority=createDelegatedHostToolAuthority({
    ...setup,persistBinding:true,
    activities:[{...setup.activities[0],host:{...host,directory:path.join(cwd,'host-tools')}}],
  });
  assert.equal((await authority.executeAuthorizedTool(grant)).success,true);
  assert.equal(hostToolsAreQuiescent(cwd,host.identity,host.deadlineMs),true);
});

test('通过归属和哈希校验的截图作为原生图片返回', async t => {
  const { authority, grant } = fixture(t, { image: 'valid' });
  const result = await authority.executeAuthorizedTool(grant);
  assert.equal(result.success, true);
  assert.deepEqual(result.image, { type: 'image', mimeType: 'image/png', data: tinyPng });
  assert.match(result.structuredContent.output['result.image_ref'].path, /^registered-evidence\//);
});

test('截图哈希和文件不匹配时拒绝返回未经验证的图片', async t => {
  const { authority, effects, grant } = fixture(t, { image: 'tampered' });
  await assert.rejects(authority.executeAuthorizedTool(grant), /host_tool_image_invalid/);
  assert.equal(effects().length, 1);
});
