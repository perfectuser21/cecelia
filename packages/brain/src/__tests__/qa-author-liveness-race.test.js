import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { boundAuthor } from './helpers/qa-author-fixture.js';

const pool = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), release: vi.fn() }));
vi.mock('../db.js', () => ({ default: pool }));
vi.mock('child_process', () => ({ spawn: vi.fn(), execSync: vi.fn(() => '0\n') }));
vi.mock('../task-router.js', () => ({ getInternalTaskHandler: vi.fn(() => null), getTaskLocation: vi.fn(() => 'us') }));
let probe, suspects;
beforeAll(async () => {
  const executor = await import('../executor.js');
  probe = executor.probeTaskLiveness;
  suspects = executor.suspectProcesses;
});
beforeEach(() => { pool.query.mockReset(); pool.connect.mockResolvedValue(pool); suspects.clear(); });


describe('QA 作者活性竞态', () => {
  it('版本变更导致回队 CAS 不匹配时不写回队事件', async () => {
    const fixture = boundAuthor();
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: [] };
      if (/UPDATE tasks SET status = 'queued'/.test(sql)) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
    await probe();
    expect(pool.query.mock.calls.filter(([sql]) => /INSERT INTO task_events/.test(sql))).toHaveLength(0);
  });

  it('路由权威读取失败时不回队，交给下一轮核验', async () => {
    const fixture = boundAuthor();
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) throw new Error('authority unavailable');
      return { rows: [], rowCount: 0 };
    });
    await expect(probe()).rejects.toThrow('authority unavailable');
    expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET status = 'queued'/.test(sql))).toHaveLength(0);
  });

});
