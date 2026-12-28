import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { reconcileManagedCodingExit } from '../managed-coding-exit-reconcile.js';
import { createManagedCodingExitReaper } from '../managed-coding-exit-reaper.js';

const taskId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const repo = 'perfectuser21/zenithjoy-toonflow';
const branch = 'cp-route-api-b923c554';
const identity = { task_id: taskId, run_id: runId, repo, branch, machine_id: 'us-mac-m4', account_id: 'team6' };
const launch = { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' };
const exited = { ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null };

function fixture({ receipt = exited, launchReceipt = launch, candidate = false, changed = false } = {}) {
  const task = { id: taskId, task_type: 'codex_dev', status: 'in_progress', executor_kind: 'external-worker',
    claimed_by: 'brain-tick-7', claimed_at: '2026-12-10T23:47:53.405Z',
    payload: { base_repo: repo, repo: 'zenithjoy-toonflow', branch, current_run_id: runId, director_request: true },
    result: candidate ? { ship_candidate: { task_id: taskId, stage: 'candidate' } } : {}, coding_launch: launchReceipt };
  const writes = [];
  let reads = 0;
  const query = vi.fn(async (sql, params = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) return { rows: [], rowCount: 0 };
    if (/pg_try_advisory_xact_lock/i.test(sql)) return { rows: [{ acquired: true }] };
    if (/SELECT 1 FROM tasks t WHERE/i.test(sql)) return { rowCount: 1, rows: [{}] };
    if (/SELECT\s+task_id\s+FROM\s+task_leases/i.test(sql)) return { rows: [] };
    if (/^\s*SELECT/i.test(sql)) {
      reads++;
      if (writes.includes('run') || writes.includes('pending')) return { rows: [] };
      const row = structuredClone(task);
      if (changed && reads > 1) row.claimed_by = 'brain-tick-changed';
      return { rows: [row] };
    }
    if (/UPDATE\s+task_runs\s+SET\s+result/i.test(sql)) { writes.push('pending'); return { rows: [], rowCount: 1 }; }
    if (/UPDATE\s+tasks\s+t\s+SET\s+status/i.test(sql)) return { rowCount: 1 };
    if (/INSERT\s+INTO\s+task_events/i.test(sql)) { writes.push('event'); return { rows: [], rowCount: 1 }; }
    throw new Error(`Unexpected database operation: ${sql}`);
  });
  const client = { query, release: vi.fn() };
  const pool = { query, connect: async () => client };
  const inspect = vi.fn(async () => {
    if (receipt instanceof Error) throw receipt;
    return receipt;
  });
  const finishRun = vi.fn(async ({ runId: completed }) => {
    expect(completed).toBe(runId);
    writes.push('run');
    return { updated: true };
  });
  const emit = vi.fn();
  const reconcileMerge = vi.fn(async () => ({ status: 'completed' }));
  return { task, writes, query, inspect, finishRun, emit,
    reconcileMerge,
    run: () => reconcileManagedCodingExit({ pool, taskId }, { inspect, finishRun, emit, reconcileMerge }) };
}

describe('受管编码进程退出对账', () => {
  it('只回收已绑定的非零退出，保留原任务，重复执行不重复写入', async () => {
    const f = fixture();
    await f.run();
    expect(f.inspect).toHaveBeenCalledOnce();
    expect(f.inspect).toHaveBeenCalledWith(expect.objectContaining(identity));
    expect(f.task.status).toBe('in_progress');
    expect(f.writes).toEqual(['run', 'event']);
    expect(f.finishRun).toHaveBeenCalledOnce();
    expect(f.finishRun).toHaveBeenCalledWith(expect.objectContaining({ runId, status: 'failed', exitCode: 1 }), expect.anything());
    await f.run();
    expect(f.writes).toEqual(['run', 'event']);
    expect(f.finishRun).toHaveBeenCalledOnce();
  });

  it.each([
    ['仍在运行', { ...exited, status: 'running', exit_code: null }],
    ['零退出不等于业务完成', { ...exited, exit_code: 0 }],
    ['退出码未知', { ...exited, exit_code: null }],
    ['运行身份不符', { ...exited, run_id: '33333333-3333-4333-8333-333333333333' }],
    ['任务身份不符', { ...exited, task_id: '44444444-4444-4444-8444-444444444444' }],
    ...['repo', 'branch', 'machine_id', 'account_id'].map(key => [key + ' 不符', { ...exited, [key]: 'other' }]),
    ['验签失败', new Error('invalid_signature')],
    ['无回执', null],
  ])('%s时保留现状', async (_case, receipt) => {
    const f = fixture({ receipt });
    await f.run();
    expect(f.task.status).toBe('in_progress');
    expect(f.writes).toEqual([]);
    expect(f.finishRun).not.toHaveBeenCalled();
  });

  it('缺失原始 accepted 启动绑定不查询或更改任务', async () => {
    const f = fixture({ launchReceipt: null });
    await f.run();
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });

  it('已有 candidate 的可信非零退出落账后从原单恢复交付且重复回调只恢复一次', async () => {
    const f = fixture({ candidate: true });
    await f.run();
    await f.run();
    expect(f.writes).toEqual(['pending', 'event']);
    expect(f.reconcileMerge).toHaveBeenCalledOnce();
    expect(f.reconcileMerge).toHaveBeenCalledWith({ pool: expect.anything(), taskId, managedDelivery: true,
      freshExit: { launch, candidate: f.task.result.ship_candidate, receipt: expect.objectContaining({
        ...exited, claimed_by: f.task.claimed_by, claimed_at: f.task.claimed_at, retry_safe: false,
      }) } });
  });

  it.each([
    ['进程尚未退出', { receipt: { ...exited, status: 'running', exit_code: null } }],
    ['退出回执缺证', { receipt: null }],
    ['事务内身份变化', { changed: true }],
  ])('%s时不恢复 candidate 交付', async (_case, options) => {
    const f = fixture({ candidate: true, ...options });
    await f.run();
    expect(f.reconcileMerge).not.toHaveBeenCalled();
  });
});

it('定时收割仅对已领取且超过宽限期的受管运行逐项核验，单项失败不影响其他任务', async () => {
  const pool = { query: vi.fn(async () => ({ rows: [{ id: taskId, global_budget_available: true }, { id: runId, global_budget_available: true }] })) };
  const reconcile = vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce({ status: 'failed' });
  await createManagedCodingExitReaper({ reconcile })(pool);
  expect(pool.query).toHaveBeenCalledTimes(2);
  const sql = pool.query.mock.calls[1][0];

  expect(sql).toMatch(/in_progress/);
  expect(sql).toMatch(/interval/);
  expect(reconcile).toHaveBeenCalledTimes(2);
});

it('可信退出首次 deferred 后仍由同一收割器重试原单交付', async () => {
  const pool = { query: vi.fn(async () => ({ rows: [{ id: taskId, delivery_pending: true, global_budget_available: true }] })) };
  const reconcile = vi.fn();
  const recover = vi.fn().mockResolvedValue({ status: 'completed' });
  await createManagedCodingExitReaper({ reconcile, recover })(pool);
  expect(reconcile).not.toHaveBeenCalled();
  expect(recover).toHaveBeenCalledOnce();
  expect(recover).toHaveBeenCalledWith({ pool, taskId, managedDelivery: true });
  expect(pool.query.mock.calls[1][0]).toMatch(/managed_coding_exit/);
  expect(pool.query.mock.calls[1][0]).toMatch(/ship_terminal/);
  expect(pool.query.mock.calls[1][0]).toMatch(/COUNT\(\*\).*< 10/s);
  expect(pool.query.mock.calls[1][0]).toMatch(/event_type='managed_delivery_rejected'/);
  expect(pool.query.mock.calls[1][0]).toMatch(/interval '2 minutes'/);
});

it('前十项无法确认时下一轮继续扫描后续任务', async () => {
  const first = Array.from({ length: 10 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    claimed_at: '2026-12-10T23:47:53.405Z', global_budget_available: true,
  }));
  const pool = { query: vi.fn().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: first })
    .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: taskId, global_budget_available: true }] }) };
  const reconcile = vi.fn().mockResolvedValue({ status: 'unconfirmed' });
  const reaper = createManagedCodingExitReaper({ reconcile });
  await reaper(pool);
  await reaper(pool);
  expect(pool.query.mock.calls[3][1]).toEqual([first[9].claimed_at, first[9].id]);
  expect(reconcile).toHaveBeenCalledWith({ pool, taskId });
});

it('离线验收快照不安装外部依赖也能载入真实对账入口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coding-exit-offline-'));
  try {
    const file = join(dir, 'entry.mjs');
    await writeFile(join(dir, 'package.json'), '{"type":"module"}');
    await writeFile(join(dir, 'managed-coding-exit-identity.js'), await readFile(new URL('../managed-coding-exit-identity.js', import.meta.url)));
    await writeFile(join(dir, 'workspace-resume-launch-evidence.js'), await readFile(new URL('../workspace-resume-launch-evidence.js', import.meta.url)));
    await writeFile(file, await readFile(new URL('../managed-coding-exit-reconcile.js', import.meta.url)));
    // 让原生 Node 在快照目录解析依赖，避免 Vitest 的工作区加载器代替离线环境。
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { reconcileManagedCodingExit } from './entry.mjs';
      let calls = 0;
      const pool = { query: async () => { calls++; return { rows: [] }; } };
      const outcome = await reconcileManagedCodingExit({ pool, taskId: process.argv[1] });
      process.stdout.write(JSON.stringify({ outcome, calls }));
    `, taskId], { cwd: dir, env: {}, encoding: 'utf8', timeout: 5000 });
    expect(JSON.parse(result)).toEqual({ outcome: { status: 'unconfirmed' }, calls: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
