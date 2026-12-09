import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorkflowScopedToolAuthority } from '../workflow-scoped-tool-authority.mjs';

const parent = '01a25a69-fd91-7af1-a6f8-8bb18475031e';
const parentTurn = '01a25a69-ff9c-7892-bfae-22bac53f8214';
const child = '01a25a6a-31ec-7e90-98d2-23d9d8837db4';
const childTurn = '01a25a6a-3213-7492-905e-b0fe083f9919';
const nextChild = 'child-beta', nextTurn = 'turn-beta';
const callId = 'exec-03b2d673-7107-44c9-b862-54a68c42dd23';
const serverName = 'scope_probe', tool = 'scope_probe';

function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'workflow-scoped-auth-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = path.join(dir, 'Workflow.md'), alpha = path.join(dir, 'Alpha.md'), beta = path.join(dir, 'Beta.md');
  for (const file of [workflow, alpha, beta]) writeFileSync(file, 'fixture\n');
  const gate = createWorkflowScopedToolAuthority({ parentThreadId: parent, parentTurnId: parentTurn, serverName, workflowSkillPath: workflow,
    activities: [{ key: 'alpha', skillPath: alpha, tools: [tool] }, { key: 'beta', skillPath: beta, tools: ['beta_probe'] }] });
  const lifecycle = (kind, key = 'alpha', agentThreadId = child, threadId = parent, turnId = parentTurn) =>
    gate.observe({ method: 'item/completed', params: { threadId, turnId,
      item: { type: 'subAgentActivity', kind, agentPath: '/root/' + key, agentThreadId } } });
  const turn = (kind, threadId = child, turnId = childTurn, status = 'completed') =>
    gate.observe({ method: `turn/${kind}`, params: { threadId, turn: { id: turnId, status } } });
  const skillRead = ({ file = alpha, threadId = child, turnId = childTurn, exitCode = 0, type = 'read' } = {}) =>
    gate.observe({ method: 'item/completed', params: { threadId, turnId,
      item: { type: 'commandExecution', exitCode, commandActions: [{ type, path: file }] } } });
  const start = ({ id = callId, threadId = child, turnId = childTurn, args = { marker: 'CHILD-ARCH-913' }, server = serverName, name = tool } = {}) =>
    gate.observe({ method: 'item/started', params: { threadId, turnId,
      item: { id, type: 'mcpToolCall', status: 'inProgress', server, tool: name, arguments: args } } });
  const request = ({ id = callId, threadId = child, turnId = childTurn, args = { marker: 'CHILD-ARCH-913' }, name = tool, sessionId = parent } = {}) =>
    ({ _meta: { callId: id, threadId, sessionId,
      'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId, session_id: sessionId } }, name, arguments: args });
  const rootRead = () => skillRead({ file: workflow, threadId: parent, turnId: parentTurn });
  function prepare() { rootRead(); lifecycle('started'); turn('started'); skillRead(); }
  return { gate, workflow, alpha, beta, lifecycle, turn, skillRead, start, request, prepare, rootRead };
}

test('observed native child read and matching MCP event authorize exactly one call', t => {
  const f = setup(t);
  f.prepare();
  const args = { n: 4, marker: 'CHILD-ARCH-913' };
  f.start({ args });
  args.n = 99;
  assert.deepEqual(f.gate.consume(f.request({ args: { marker: 'CHILD-ARCH-913', n: 4 } })),
    { status: 'authorized', activityKey: 'alpha', threadId: child, turnId: childTurn, callId, tool,
      arguments: { n: 4, marker: 'CHILD-ARCH-913' } });
  assert.equal(f.gate.consume(f.request({ args: { marker: 'CHILD-ARCH-913', n: 4 } })).status, 'denied');
});

test('transport can retry a matching active request before the native tool event arrives', t => {
  const f = setup(t);
  f.prepare();
  assert.equal(f.gate.consume(f.request()).status, 'notObserved');
  f.start();
  assert.equal(f.gate.consume(f.request()).status, 'authorized');
});

test('parent completion revokes authority immediately even if the child terminal event arrives afterwards',t=>{
  const f=setup(t);
  f.prepare();
  f.start();
  f.lifecycle('completed');
  assert.equal(f.gate.consume(f.request()).status,'denied');
  f.turn('completed');
  f.lifecycle('started','beta',nextChild);
  f.turn('started',nextChild,nextTurn);
  f.skillRead({file:f.beta,threadId:nextChild,turnId:nextTurn});
  const beta={id:'beta-call',threadId:nextChild,turnId:nextTurn,name:'beta_probe'};
  f.start(beta);
  assert.equal(f.gate.consume(f.request(beta)).status,'authorized');
});

test('root, fabricated peers and other sessions or turns cannot consume child authority', t => {
  const f = setup(t);
  f.prepare();
  f.start();
  for (const overrides of [{ threadId: parent, turnId: parentTurn }, { threadId: 'unlisted' }, { turnId: 'different' }, { sessionId: 'external' }]) {
    assert.equal(f.gate.consume(f.request(overrides)).status, 'denied');
  }
  const inconsistent = f.request();
  inconsistent._meta['x-codex-turn-metadata'].thread_id = parent;
  assert.equal(f.gate.consume(inconsistent).status, 'denied');
  assert.equal(f.gate.consume(f.request()).status, 'authorized');
});

test('native tool args, name, and server are checked independently', t => {
  const f = setup(t);
  f.prepare();
  f.start();
  assert.equal(f.gate.consume(f.request({ args: { marker: 'substitution' } })).status, 'denied');
  assert.equal(f.gate.consume(f.request({ name: 'unregistered' })).status, 'denied');
  f.start({ id: 'foreign-call', server: 'foreign-server' });
  assert.equal(f.gate.consume(f.request({ id: 'foreign-call' })).status, 'denied');
  assert.equal(f.gate.consume(f.request()).status, 'authorized');
});

test('no read attribution across paths, turns, agents, failed exits, or non-read events', t => {
  const f = setup(t);
  f.rootRead();
  f.lifecycle('started');
  f.turn('started');
  for (const read of [{ file: f.beta }, { turnId: 'different' }, { threadId: parent }, { exitCode: 1 }, { type: 'unknown' }]) {
    f.skillRead(read);
  }
  f.start();
  f.skillRead();
  assert.equal(f.gate.consume(f.request()).status, 'denied');
  f.start({ id: 'fresh-call' });
  assert.equal(f.gate.consume(f.request({ id: 'fresh-call' })).status, 'authorized');
});

test('unconsumed completed tool events and later or finished child turns are denied', t => {
  const f = setup(t);
  f.prepare();
  f.start();
  f.gate.observe({ method: 'item/completed', params: { threadId: child, turnId: childTurn,
    item: { type: 'mcpToolCall', id: callId } } });
  assert.equal(f.gate.consume(f.request()).status, 'denied');
  f.start({ id: 'late-call' });
  f.turn('completed');
  assert.equal(f.gate.consume(f.request({ id: 'late-call' })).status, 'denied');
  f.lifecycle('completed');
  f.lifecycle('started', 'beta', nextChild);
  f.turn('started', nextChild, nextTurn);
  f.skillRead({ file: f.beta, threadId: nextChild, turnId: nextTurn });
  f.start({ id: 'beta-call', threadId: nextChild, turnId: nextTurn, name: 'beta_probe' });
  assert.equal(f.gate.consume(f.request({ id: 'beta-call', threadId: nextChild, turnId: nextTurn, name: 'beta_probe' })).activityKey, 'beta');
  assert.equal(f.gate.consume(f.request()).status, 'denied');
});

test('an extra, nested, or out-of-order child invalidates the run authority', async t => {
  for (const [name, unexpected] of [
    ['overlap', f => f.lifecycle('started', 'beta', nextChild)],
    ['unknown', f => f.lifecycle('started', 'unregistered', 'new-child')],
    ['nested', f => f.lifecycle('started', 'beta', 'grandchild', child, childTurn)],
    ['wrong parent turn', f => f.lifecycle('started', 'beta', nextChild, parent, 'wrong-turn')],
  ]) await t.test(name, st => {
    const f = setup(st);
    f.prepare(); f.start(); unexpected(f);
    assert.equal(f.gate.consume(f.request()).status, 'denied');
  });
});

test('native dynamic callback uses its own thread, turn, namespace, arguments, and single-use call ID', t => {
  const f = setup(t);
  f.prepare();
  const params = { threadId: child, turnId: childTurn, callId, namespace: null, tool, arguments: { marker: 'CHILD-ARCH-913' } };
  assert.equal(f.gate.consumeDynamic(params).status, 'notObserved');
  f.gate.observe({ method: 'item/started', params: { threadId: child, turnId: childTurn, item: {
    type: 'dynamicToolCall', id: callId, namespace: null, tool, status: 'inProgress', arguments: params.arguments,
  } } });
  for (const overrides of [{ threadId: parent, turnId: parentTurn }, { namespace: 'foreign' }, { arguments: { marker: 'substituted' } }]) {
    assert.equal(f.gate.consumeDynamic({ ...params, ...overrides }).status, 'denied');
  }
  assert.equal(f.gate.consume(f.request()).status, 'denied');
  assert.deepEqual(f.gate.consumeDynamic(params), {
    status: 'authorized', activityKey: 'alpha', threadId: child, turnId: childTurn, callId, tool, arguments: params.arguments,
  });
  assert.equal(f.gate.consumeDynamic(params).status, 'denied');
});

test('a child cannot gain tool authority if principal started before actual Workflow Skill read', t => {
  const f = setup(t);
  f.skillRead({ file: f.workflow, threadId: parent, turnId: 'different' });
  f.skillRead({ file: f.workflow, threadId: parent, turnId: parentTurn, exitCode: 1 });
  f.skillRead({ file: f.alpha, threadId: parent, turnId: parentTurn });
  f.lifecycle('started');
  f.rootRead();
  f.turn('started');
  f.skillRead();
  f.start();
  assert.equal(f.gate.consume(f.request()).status, 'denied');
});

test('frozen Workflow Skill is required for an authority instance', () => {
  assert.throws(() => createWorkflowScopedToolAuthority({ parentThreadId: parent, parentTurnId: parentTurn, serverName,
    activities: [{ key: 'alpha', skillPath: import.meta.filename, tools: [tool] }] }), /workflow_tool_identity_invalid/);
});
