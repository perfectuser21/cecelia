import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runClient } from './adapter.mjs';
import { supervise, authorize } from './supervise.mjs';

const id = 'c54f8866-974d-4ee2-aa86-7b9314708523';
const receipt = {
  id,
  claimed_by: 'owner',
  claimed_at: new Date().toISOString(),
  claim_epoch: '2026-12-15 01:02:03.000123+00',
  lease_seconds: 3600,
};
const task = {
  id,
  claimed_at: receipt.claimed_at,
  claimed_by: 'owner',
  status: 'in_progress',
  task_type: 'dev',
  executor_kind: 'headed-session',
  payload: { headed_manual: 'true', repo: 'cecelia', branch: 'cp-unit', work_kind: 'coding_mutation' },
  result: {
    coding_pathway_selection: {
      actor: 'owner',
      playbook: 'feature',
      source_revision: 'a'.repeat(40),
      acceptance: ['done'],
    },
  },
};
function setup() {
  const state = { id, runtime: 'codex', repo: 'cecelia', branch: 'cp-unit' };
  const control = new AbortController();
  let current = structuredClone(task);
  const calls = [];
  const prompts = [];
  const lease_until = new Date(Date.now() + 60000).toISOString();
  const options = {
    state,
    receipt: { ...receipt, lease_until },
    signal: control.signal,
    read: async () => current,
    renew: async () => lease_until,
    save: () => {},
    pulseMs: 15,
    waitMs: 2,
    stallMs: 500,
    run: async (args) => {
      calls.push(args.threadId);
      prompts.push(args.prompt);
      if (calls.length === 1) {
        await args.onThread('t1');
        throw Error('pstack_client_exit');
      }
      current.status = 'completed';
      return { status: 'complete' };
    },
  };
  return { state, current, calls, prompts, control, options };
}
test('无中间文档也能启动并按原线程恢复，仅 Brain 终态可结束', async () => {
  const { options, state, calls, prompts } = setup();
  await supervise(options);
  assert.deepEqual(calls, [undefined, 't1']);
  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /prep[_-]?prd|独立验证、看护、交付及验收/i);
    assert.match(prompt, /禁止重新建单、认领或启动监督者/);
    assert.match(prompt, /Poteto Mode、feature、autonomous-run 和适用的 autopilot-full/);
    assert.match(prompt, /Brain 原单完成且交付结果读回/);
    assert.ok(prompt.includes(task.result.coding_pathway_selection.source_revision));
  }
  assert.equal(state.status, 'completed');
});
test('客户端单轮成功不能替代 Brain 验收', async () => {
  const { options, current, state } = setup();
  let count = 0;
  options.run = async () => {
    if (++count === 2) current.status = 'completed';
    return { status: 'complete' };
  };
  await supervise(options);
  assert.equal(count, 2);
  assert.equal(state.status, 'completed');
});
test('改派、仓库或分支错配、派发单、非开发单与冻结身份不匹配均拒绝', () => {
  for (const patch of [
    { claimed_at: 'other' },
    { claimed_by: 'other' },
    { task_type: 'research' },
    { executor_kind: 'bridge' },
    { payload: { ...task.payload, branch: 'main' } },
    { payload: { ...task.payload, repo: 'other' } },
    { payload: { ...task.payload, current_run_id: 'run' } },
    { result: {} },
  ]) {
    assert.throws(() => authorize({ ...task, ...patch }, receipt, setup().state));
  }
});
test('历史文档不影响授权，仍需匹配冻结剧本和验收项', () => {
  const play = task.result.coding_pathway_selection;
  for (const key of ['prep_prd', 'coding_pathway_prep_prd']) {
    const { current, state } = setup();
    current.result[key] = { goal: 'test' };
    assert.deepEqual(authorize(current, receipt, state), play);
    state.selection = play;
    for (const patch of [{ playbook: 'bug-fix' }, { acceptance: ['other'] }]) {
      current.result.coding_pathway_selection = { ...play, ...patch };
      assert.throws(() => authorize(current, receipt, state), /authority_changed/);
    }
  }
});
test('心跳丢失与停止均会中断运行，不能再起一轮', async () => {
  for (const mode of ['lost', 'stop']) {
    const { options, control, state } = setup();
    let n = 0;
    options.run = ({ signal }) =>
      new Promise((_, reject) => {
        n++;
        if (mode === 'stop') setTimeout(() => control.abort(), 2);
        else options.renew = async () => false;
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    await supervise(options);
    assert.equal(n, 1);
    assert.equal(state.status, mode === 'stop' ? 'stopped' : 'lease_lost');
  }
});
test('暂停和终态任务均不启动客户端', async () => {
  for (const status of ['paused', 'blocked', 'cancelled', 'completed', 'failed']) {
    const { current, options, calls, state } = setup();
    current.status = status;
    await supervise(options);
    assert.deepEqual(calls, []);
    assert.equal(state.status, status);
  }
});
test('Brain 短断必须先停原客户端，再复核原单并恢复原线程', async () => {
  const { options, calls, current, state } = setup();
  options.retryMs = 2;
  let reads = 0;
  options.read = async () => {
    if (++reads >= 2 && reads <= 6) throw Error('brain_unavailable');
    return current;
  };
  let stopped = false;
  options.run = async ({ threadId, signal, onThread }) => {
    calls.push(threadId);
    if (!threadId) {
      await onThread('original');
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      stopped = true;
      throw signal.reason;
    }
    assert.ok(stopped);
    current.status = 'completed';
    return { status: 'complete' };
  };
  await supervise(options);
  assert.deepEqual(calls, [undefined, 'original']);
  assert.equal(state.status, 'completed');
});

test('读后结单与续租冲突时先停客户端，仅凭同单终态修正失权', async () => {
  for (const outcome of ['completed', 'failed', 'other', 'in_progress']) {
    const { options, current, state, calls } = setup();
    let stopped = false;
    let renewals = 0;
    options.read = async () => {
      if (!renewals) return current;
      assert.ok(stopped);
      return outcome === 'other' ? { id: 'other', status: 'completed' } : { ...current, status: outcome };
    };
    options.run = async ({ signal }) => {
      calls.push('running');
      options.renew = async () => {
        renewals++;
        return false;
      };
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      stopped = true;
      throw signal.reason;
    };
    await supervise(options);
    assert.deepEqual(calls, ['running']);
    assert.equal(renewals, 1);
    assert.equal(state.status, { other: 'authority_changed', in_progress: 'lease_lost' }[outcome] ?? outcome);
  }
});

test('启动续租被拒后遇短断只复读终态，不重发心跳', async () => {
  const { options, state, calls } = setup();
  options.retryMs = 1;
  let reads = 0;
  let renewals = 0;
  options.read = async () => {
    if (!renewals) return task;
    if (++reads === 1) throw Error('brain_unavailable');
    return { id, status: 'completed' };
  };
  options.renew = async () => {
    renewals++;
    return false;
  };
  await supervise(options);
  assert.equal(state.status, 'completed');
  assert.equal(renewals, 1);
  assert.deepEqual(calls, []);
});

test('心跳短断后必须重新读取授权，持续断线有界停机', async () => {
  for (const changed of [true, false]) {
    const { options, calls, current, state } = setup();
    options.retryMs = 2;
    let attempts = 0;
    options.renew = async () => {
      attempts++;
      if (changed) current.claimed_by = 'another';
      throw Error('brain_unavailable');
    };
    await supervise(options);
    assert.deepEqual(calls, []);
    assert.equal(state.status, changed ? 'authority_changed' : 'brain_unavailable');
    assert.equal(attempts, changed ? 1 : 7);
  }
});

test('候选每轮变化也不能绕过同一原单的恢复上限', async () => {
  const { options, current, state, calls } = setup();
  options.run = async ({ threadId, onThread }) => {
    calls.push(threadId);
    if (!threadId) await onThread('t1');
    current.result.ship_candidate = { head_sha: String(calls.length).repeat(40) };
    if (calls.length > 5) return { status: 'blocked' };
    throw Error('pstack_client_exit');
  };
  await supervise(options);
  assert.equal(state.status, 'needs_review');
  assert.deepEqual(calls, [undefined, 't1', 't1', 't1', 't1']);
});

test('技术中断后失权或租约过期均禁止继续', async () => {
  for (const reason of ['authority_changed', 'lease_lost']) {
    const { options, current, state, calls } = setup();
    options.run = async ({ threadId, onThread }) => {
      calls.push(threadId);
      await onThread('t1');
      if (reason === 'authority_changed') current.claimed_by = 'other';
      else state.until = new Date(0).toISOString();
      throw Error('pstack_client_exit');
    };
    await supervise(options);
    assert.equal(state.status, reason);
    assert.deepEqual(calls, [undefined]);
  }
});

for (const scenario of ['technical', 'decision', 'paused', 'stale', 'interrupted']) {
  test('监督 Codex 原线程按本轮回执接续或停机 ' + scenario, async (t) => {
    const { options, state, current, calls } = setup();
    const cwd = mkdtempSync(join(tmpdir(), 'pstack-resume-'));
    const original = process.env.PSTACK_CODEX_BIN;
    process.env.PSTACK_CODEX_BIN = join(cwd, 'codex');
    t.after(() => {
      if (original) process.env.PSTACK_CODEX_BIN = original;
      else delete process.env.PSTACK_CODEX_BIN;
      rmSync(cwd, { recursive: true, force: true });
    });
    writeFileSync(process.env.PSTACK_CODEX_BIN, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(0); }
const fs = require('node:fs');
const scenario = '${scenario}';
const thread = { id: 't1', ephemeral: false, cwd: process.cwd(), turns: [] };
const resumed = fs.existsSync('goal');
const goal = resumed ? JSON.parse(fs.readFileSync('goal')) : { threadId: thread.id, updatedAt: 100 };
if (resumed && scenario === 'paused') goal.status = 'paused';
const item = { type: 'agentMessage', phase: 'final_answer',
  text: scenario === 'decision' ? '需合并授权 PSTACK_RETRY:delivery_pending' : 'PSTACK_RETRY:delivery_pending' };
const turn = { id: 'turn1', status: 'completed', items: [item] };
if (resumed) thread.turns.push(turn);
const send = event => console.log(JSON.stringify(event));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (id == null) return;
  fs.appendFileSync('trace', line + '\\n');
  if (method === 'thread/goal/set') {
    if (!resumed) goal.objective = params.objective;
    goal.status = params.status;
  }
  send({id, result: {goal, thread}});
  if (method !== 'thread/goal/set') return;
  goal.status = resumed ? 'complete' : 'blocked';
  fs.writeFileSync('goal', JSON.stringify(goal));
  send({method:'item/completed', params:{threadId:thread.id, turnId:turn.id, item}});
  if (scenario === 'stale') { turn.id = 'turn2'; turn.items = []; }
  if (scenario === 'interrupted') turn.status = 'interrupted';
  send({method:'turn/completed', params:{threadId:thread.id, turn}});
});
`, { mode: 0o700 });
    state.cwd = cwd;
    options.stallMs = 5000;
    options.run = async (args) => {
      calls.push(args.threadId);
      const result = await runClient(args);
      if (result.status === 'complete') current.status = 'completed';
      return result;
    };
    await supervise(options);
    const trace = readFileSync(join(cwd, 'trace'), 'utf8').trim().split('\n').map(JSON.parse);
    const methods = (name) => trace.filter(({ method }) => method === name);
    const activations = methods('thread/goal/set');
    assert.equal(methods('thread/start').length, 1);
    assert.equal(methods('turn/start').length, 0);
    if (scenario === 'technical') {
      assert.equal(state.status, 'completed');
      assert.deepEqual(calls, [undefined, 't1']);
      assert.match(activations[0].params.objective, /PSTACK_RETRY:delivery_pending/);
      assert.equal(methods('thread/resume').length, 1);
      assert.deepEqual(activations.slice(1).map(({ params }) => params), [{ threadId: 't1', status: 'active' }]);
    } else {
      assert.equal(activations.length, 1);
      assert.equal(methods('thread/resume').length, 0);
      if (scenario === 'paused') assert.equal(state.status, 'paused');
      else assert.equal(calls.length, 1);
    }
  });
}

test('客户端正常返回不能覆盖在途心跳的拒绝', async () => {
  const { options, calls, state } = setup();
  const finish = Promise.withResolvers();
  let denied = 0;
  options.run = async () => {
    calls.push('running');
    if (calls.length > 1) return { status: 'blocked' };
    options.renew = async () => {
      if (++denied > 1) return options.receipt.lease_until;
      finish.resolve();
      await new Promise(resolve => setImmediate(resolve));
      return false;
    };
    await finish.promise;
    return { status: 'complete' };
  };
  await supervise(options);
  assert.equal(state.status, 'lease_lost');
  assert.equal(denied, 1);
  assert.deepEqual(calls, ['running']);
});

test('恢复心跳返回时原租约已过期，不能凭新期限继续', async () => {
  const { options, state, calls } = setup();
  let renewals = 0;
  options.renew = async () => {
    if (++renewals === 2) state.until = new Date(0).toISOString();
    return new Date(Date.now() + 60000).toISOString();
  };
  await supervise(options);
  assert.equal(state.status, 'lease_lost');
  assert.deepEqual(calls, [undefined]);
});
