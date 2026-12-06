import { describe, expect, it, vi } from 'vitest';
import { recoverManagedCiRun } from '../managed-ci-recovery.js';

const taskId = '11111111-1111-4111-8111-111111111111';
const oldRun = '22222222-2222-4222-8222-222222222222';
const repo = 'perfectuser21/cecelia';
const branch = 'cp-original-candidate';
const head = 'a'.repeat(40);
const url = `https://github.com/${repo}/pull/71`;
const observed = { repo, pr: 71, head, branch, run: 801, attempt: 2, run_url: `${url.split('/pull/')[0]}/actions/runs/801`, failed_jobs: [] };
const owner = { task_id: taskId, run_id: oldRun, account_id: 'team1', machine_id: 'us-mac-m4', repo, branch,
  status: 'accepted', schema_version: 'fleet-coding-start/v1' };

function harness({ exit = 'exited', mutate = task => task } = {}) {
  const order = [];
  let task = mutate({ id: taskId, task_type: 'codex_dev', status: 'in_progress', claimed_by: 'original-owner',
    claimed_at: new Date('2026-12-01T10:00:00Z'), executor_kind: 'external-worker',
    payload: { branch, repo: 'cecelia', current_run_id: oldRun },
    result: { coding_pathway_selection: { actor: 'original-owner', acceptance: ['frozen'] },
      ship_candidate: { task_id: taskId, repo, pr_number: 71, pr_url: url, head_sha: head, actor: 'original-owner',
        pr_state: 'OPEN', merged: false } },
    coding_launch: owner });
  const responses = [];
  const query = vi.fn(async (sql, params) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') { order.push(sql); return {}; }
    if (sql.includes('SELECT')) return { rows: [structuredClone(task)] };
    if (sql.includes('UPDATE task_runs')) {
      expect(params[1]).toBe(task.payload.current_run_id);
      expect(params[3]).toEqual(task.recovery_reservation);
      task.coding_launch = params[2];
      order.push('launch-receipt');
      return { rows: [{ coding_launch: task.coding_launch }], rowCount: 1 };
    }
    if (sql.includes('UPDATE')) {
      if (sql.includes('AND NOT (result ?') && params[3] !== task.payload.current_run_id) return { rowCount: 0 };
      order.push('persist');
      const [id, runId, receipt] = params;
      expect(id).toBe(taskId);
      task = { ...task, payload: { ...task.payload, current_run_id: runId },
        ...(runId !== task.payload.current_run_id && { coding_launch: null }),
        result: { ...task.result, managed_ci_recovery: JSON.parse(receipt) } };
      return { rowCount: 1 };
    }
    throw Error(sql);
  });
  const client = { query, release: vi.fn() };
  const pool = { query, connect: async () => client };
  const deps = {
    inspect: vi.fn(async ({ run_id }) => ({ ...owner, run_id, schema_version: 'fleet-coding-inspect/v1',
      status: exit, exit_code: exit === 'exited' ? 1 : null })),
    verify: vi.fn(() => ({ verdict: 'recorded' })),
    startRun: vi.fn(async ({ runId, context }) => {
      order.push('run');
      task.recovery_reservation = context.managed_ci_recovery;
      return { id: runId, created: true };
    }),
    launch: vi.fn(async identity => {
      await identity.confirmReservation();
      order.push('launch');
      responses.push(identity);
      return { ...owner, status: 'accepted', run_id: identity.runId };
    }),
  };
  return { run: event => recoverManagedCiRun({ pool, observed: event ?? observed }, deps), deps, order, responses,
    task: () => task };
}

describe('真实 CI 失败唤醒原受管任务', () => {
  it('原 run 经签名退出，事务提交后同账号、同分支续跑，保留原任务和冻结验收', async () => {
    const f = harness();
    const result = await f.run();
    expect(result.status).toBe('launched');
    expect(result.pr).toBe(71);
    expect(f.task().coding_launch).toMatchObject({ task_id: taskId, run_id: result.run_id, repo, branch,
      account_id: 'team1', machine_id: 'us-mac-m4', schema_version: 'fleet-coding-start/v1', status: 'accepted' });
    expect(f.order).toEqual(['BEGIN', 'persist', 'run', 'COMMIT', 'launch', 'BEGIN', 'persist', 'launch-receipt', 'COMMIT']);
    expect(f.responses[0]).toMatchObject({ taskId, branch, accountId: 'team1' });
    expect(f.task().claimed_by).toBe('original-owner');
    expect(f.task().result.coding_pathway_selection.acceptance).toEqual(['frozen']);
    expect(f.task().result.ship_candidate.head_sha).toBe(head);
    const replay = await f.run();
    expect(replay.run_id).toBe(result.run_id);
    expect(f.deps.launch).toHaveBeenCalledTimes(1);
  });

  it('原始启动响应丢失后，接受受管 Worker 留存的签名读回作为身份', async () => {
    const f = harness({ mutate: task => ({
      ...task, coding_launch: { ...owner, schema_version: 'fleet-coding-inspect/v1', status: 'running' },
    }) });
    expect((await f.run()).status).toBe('launched');
    expect(f.deps.launch).toHaveBeenCalledTimes(1);
  });

  it('旧 worker 活着或状态未知时不派第二个', async () => {
    for (const exit of ['running', 'unknown']) {
      const f = harness({ exit });
      await expect(f.run()).rejects.toMatchObject({ code: 'MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED' });
      expect(f.deps.launch).not.toHaveBeenCalled();
      expect(f.order).toEqual([]);
    }
  });

  it('并发失败事件只保留一个运行编号，且拒绝未登记于 task_runs 的自填标记', async () => {
    const f = harness();
    const attempts = await Promise.all([f.run(), f.run()]);
    expect(attempts[0].run_id).toBe(attempts[1].run_id);
    expect(f.deps.startRun).toHaveBeenCalledTimes(1);
    expect(f.deps.launch).toHaveBeenCalledTimes(1);
    const fake = harness({ mutate: task => ({
      ...task, result: { ...task.result, managed_ci_recovery: { ...observed, run_id: oldRun, status: 'reserved' } },
    }) });
    await expect(fake.run()).rejects.toMatchObject({ code: 'MANAGED_CI_RECOVERY_ALREADY_RESERVED' });
    expect(fake.deps.launch).not.toHaveBeenCalled();
  });

  it('Worker 响应中断后复用同一个已登记运行编号', async () => {
    const f = harness();
    f.deps.launch.mockRejectedValueOnce(Error('lost transport reply'));
    await expect(f.run()).rejects.toThrow('lost transport reply');
    const first = f.task().payload.current_run_id;
    f.deps.inspect.mockResolvedValueOnce({ status: 'not_found' });
    expect((await f.run()).run_id).toBe(first);
    expect(f.deps.startRun).toHaveBeenCalledTimes(1);
    expect(f.deps.launch.mock.calls.map(([identity]) => identity.runId)).toEqual([first, first]);
  });

  it('新 run 启动回包丢失后用新 run 的认证 inspect 写回，不采用旧 run 回执', async () => {
    const f = harness();
    f.deps.launch.mockRejectedValueOnce(Error('lost transport reply'));
    await expect(f.run()).rejects.toThrow('lost transport reply');
    const newRun = f.task().payload.current_run_id;
    expect((await f.run()).run_id).toBe(newRun);
    expect(f.task().coding_launch).toMatchObject({ run_id: newRun, schema_version: 'fleet-coding-inspect/v1' });
    expect(f.task().coding_launch.run_id).not.toBe(oldRun);
    expect(f.deps.launch).toHaveBeenCalledOnce();
  });

  it('旧 HEAD、无受管来源的原任务、变更分支都不检查 worker 或重新派发', async () => {
    for (const mutate of [
      task => ({ ...task, task_type: 'dev', executor_kind: 'headed-session' }),
      task => ({ ...task, result: { ...task.result, ship_candidate: { ...task.result.ship_candidate, head_sha: 'b'.repeat(40) } } }),
      task => ({ ...task, coding_launch: { ...owner, branch: 'cp-other' } }),
      task => ({ ...task, payload: { ...task.payload, repo: 'zenithjoy-workspace' } }),
    ]) {
      const f = harness({ mutate });
      await expect(f.run()).rejects.toMatchObject({ code: 'MANAGED_CI_RECOVERY_INELIGIBLE' });
      expect(f.deps.inspect).not.toHaveBeenCalled();
      expect(f.deps.launch).not.toHaveBeenCalled();
    }
  });
});
