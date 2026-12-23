import test from 'node:test';
import assert from 'node:assert/strict';
import { supervise, authorize } from './supervise.mjs';

const id = 'c54f8866-974d-4ee2-aa86-7b9314708523';
const receipt = {
  id,
  claimed_by: 'owner',
  claimed_at: new Date().toISOString(),
  claim_epoch: '2026-12-15 01:02:03.000123+00',
  lease_seconds: 3600,
  lease_until: new Date(Date.now() + 60000).toISOString(),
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
  const options = {
    state,
    receipt,
    signal: control.signal,
    read: async () => current,
    renew: async () => receipt.lease_until,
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
    if (++reads === 2) throw Error('brain_unavailable');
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
    assert.equal(attempts, changed ? 1 : 4);
  }
});
