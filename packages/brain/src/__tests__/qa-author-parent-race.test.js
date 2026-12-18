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


describe('QA 作者父候选竞态', () => {
  it('父候选在初次检查后恢复有效时，事务重验不得回队', async () => {
    const fixture = boundAuthor();
    let authorityReads = 0;
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: ++authorityReads === 1 ? [] : [fixture] };
      if (/UPDATE tasks SET status = 'queued'/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    await probe();
    expect(authorityReads).toBe(2);
    expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET status = 'queued'/.test(sql))).toHaveLength(0);
  });

  it('已有旧错误时父候选恢复有效，也须事务重验而不能重读回队', async () => {
    const fixture = boundAuthor();
    fixture.child.error_message = 'old error';
    let authorityReads = 0;
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: ++authorityReads === 1 ? [] : [fixture] };
      return { rows: [], rowCount: 0 };
    });
    await probe();
    expect(authorityReads).toBe(2);
    expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET/.test(sql))).toHaveLength(0);
  });

});
