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


describe('受保护远端 QA 作者活性', () => {
  it('正式绑定作者仍在远端运行时，本机没有 spawn 不得回队或清 owner', async () => {
    const fixture = boundAuthor();
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: [fixture] };
      if (/UPDATE tasks SET status = 'queued'/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    await probe();
    expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET status = 'queued'/.test(sql))).toHaveLength(0);
    expect(suspects.has(fixture.child.id)).toBe(false);
  });
  it.each(['wrong-parent-head', 'wrong-route-owner', 'wrong-route-source'])('错误绑定 %s 不获得豁免', async kind => {
    const fixture = boundAuthor();
    if (kind === 'wrong-parent-head') fixture.parent.result.ship_candidate.head_sha = 'c'.repeat(40);
    if (kind === 'wrong-route-owner') fixture.receipt.evidence.owner = 'other';
    if (kind === 'wrong-route-source') fixture.receipt.source_id = 'other';
    suspects.set(fixture.child.id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
    pool.query.mockImplementation(async sql => {
      if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
      if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: [fixture] };
      if (/UPDATE tasks SET status = 'queued'/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    await probe();
    expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET status = 'queued'/.test(sql))).toHaveLength(1);
  });

});
