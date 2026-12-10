import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedTask, taskLeaseFixture } from '../helpers/task-lease-pg-fixture.js';

const database = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }));
vi.mock('../../db.js', () => ({ default: database }));
vi.mock('child_process', async original => ({ ...await original(), execSync: () => '0' }));
vi.mock('../../auto-learning.js', () => ({ processExecutionAutoLearning: vi.fn() }));
vi.mock('../../slot-allocator.js', () => ({ calculateSlotBudget: async () => ({ dispatchAllowed: true }) }));
vi.mock('../../dispatch-helpers.js', () => ({ selectNextDispatchableTask: vi.fn(), processCortexTask: vi.fn() }));
vi.mock('../../dispatch-stats.js', () => ({ recordDispatchResult: vi.fn() }));
vi.mock('../../pre-flight-check.js', () => ({ preFlightCheck: async () => ({ passed: true }), alertOnPreFlightFail: vi.fn() }));
vi.mock('../../lib/resource-health-gate.js', () => ({ resourceHealthGate: async () => ({ blocked: false }) }));
vi.mock('../../actions.js', () => ({ updateTask: vi.fn() }));

import { syncOrphanTasksOnStartup } from '../../executor.js';
import { dispatchNextTask } from '../../dispatcher.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';
import { updateTask } from '../../actions.js';

let fixture, pool;
beforeEach(async () => {
  vi.clearAllMocks();
  fixture = await taskLeaseFixture();
  pool = fixture.pool;
  await pool.query(`ALTER TABLE tasks ADD COLUMN created_at timestamptz DEFAULT now();
    CREATE TABLE work_routing_receipts(id uuid, task_id uuid, source text, source_id text)`);
  database.query.mockImplementation(pool.query.bind(pool));
  database.connect.mockImplementation(pool.connect.bind(pool));
});
afterEach(async () => { await fixture?.close(); });

async function bindRun(id, resourceReview = false, db = pool) {
  await db.query(`INSERT INTO task_runs(task_id,run_id,context,status,ended_at)
    VALUES($1,$2,$3,CASE WHEN $4 THEN 'failed' ELSE 'running' END,CASE WHEN $4 THEN now() END)`,
    [id, randomUUID(), { source: 'native-agent', native_agent: { resource_bound: resourceReview } }, resourceReview]);
}
const read = async id => (await pool.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];

describe('启动时原生 TaskRun 拥有运行权', () => {
  it.each([false, true])('保留运行中或尚未清场的 TaskRun，即使任务无原生绑定（待清场=%s）', async review => {
    const id = await seedTask(pool, { status: 'in_progress', task_type: 'research', executor_kind: 'brain-local' });
    await bindRun(id, review);
    const before = await read(id);
    expect(await syncOrphanTasksOnStartup()).toMatchObject({ external_skipped: 1, orphans_found: 0 });
    expect(await read(id)).toEqual(before);
  });

  it.each([
    ['inline', {}, 'version'],
    ['重试', { current_run_id: 'previous-run' }, 'version'],
    ['失败', { current_run_id: 'previous-run', watchdog_retry_count: 2 }, 'version'],
    ['inline', {}, 'run'],
    ['重试', { current_run_id: 'previous-run' }, 'run'],
    ['失败', { current_run_id: 'previous-run', watchdog_retry_count: 2 }, 'run'],
  ])('%s 写入前（payload=%j）出现 %s 并发变更时保留新状态', async (_branch, payload, change) => {
    const id = await seedTask(pool, { status: 'in_progress', payload });
    let afterScan;
    database.query.mockImplementationOnce(async (...args) => {
      const snapshot = await pool.query(...args);
      if (change === 'run') await bindRun(id);
      else await pool.query("UPDATE tasks SET claimed_by='new-owner' WHERE id=$1", [id]);
      afterScan = await read(id);
      return snapshot;
    });
    expect(await syncOrphanTasksOnStartup()).toMatchObject({ requeued: 0, orphans_fixed: 0 });
    expect(await read(id)).toEqual(afterScan);
  });
});

describe('派发原子认领和异常收口', () => {
  async function candidate() {
    const id = await seedTask(pool, { task_type: 'research', payload: { device_serial: 'mac-mini' } });
    const task = await read(id);
    selectNextDispatchableTask.mockResolvedValue(task);
    return task;
  }

  it('已有服务端原生 owner 的旧 queued 行不授予第二份认领', async () => {
    const task = await candidate();
    await bindRun(task.id);
    updateTask.mockRejectedValue(new Error('不应进入派发'));
    expect(await dispatchNextTask([], { nativeOnly: true })).toMatchObject({ dispatched: false, reason: 'already_claimed' });
    expect(await read(task.id)).toEqual(task);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it('认领等待任务行锁期间提交原生运行后，即使任务仍 queued 也保留原认领', async () => {
    const task = await candidate();
    const writer = await pool.connect();
    let pending;
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE tasks SET updated_at=now() WHERE id=$1', [task.id]);
      await bindRun(task.id, false, writer);
      pending = dispatchNextTask([], { nativeOnly: true });
      await vi.waitFor(async () => {
        const { rows } = await pool.query(
          'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting',
          [writer.processID]);
        expect(rows[0].waiting).toBe(true);
      });
      await writer.query('COMMIT');
      expect(await pending).toMatchObject({ dispatched: false, reason: 'already_claimed' });
      expect(await read(task.id)).toMatchObject({ status: 'queued', claimed_by: null });
      expect(updateTask).not.toHaveBeenCalled();
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
      await pending;
    }
  });

  it.each(['当前认领', '同执行者的新认领', '原生运行'])('派发异常只清理当前认领，场景 %s', async scenario => {
    const task = await candidate();
    const id = task.id;
    await pool.query("UPDATE device_locks SET locked_by=$1 WHERE device_name='mac-mini'", [id]);
    let atError;
    updateTask.mockImplementationOnce(async () => {
      if (scenario === '原生运行') await bindRun(id);
      if (scenario === '同执行者的新认领') await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 second' WHERE id=$1", [id]);
      atError = await read(id);
      throw Error('派发中断');
    });
    expect(await dispatchNextTask([], { nativeOnly: true })).toMatchObject({ dispatched: false, reason: 'dispatch_exception' });
    const lock = (await pool.query("SELECT locked_by FROM device_locks WHERE device_name='mac-mini'")).rows[0];
    if (scenario === '当前认领') {
      expect(await read(id)).toMatchObject({ status: 'failed', claimed_by: null, claimed_at: null, error_message: '派发中断' });
      expect(lock.locked_by).toBeNull();
    } else {
      expect(await read(id)).toEqual(atError);
      expect(lock.locked_by).toBe(id);
    }
  });
});
