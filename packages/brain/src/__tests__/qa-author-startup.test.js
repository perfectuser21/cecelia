import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { boundAuthor } from './helpers/qa-author-fixture.js';

const pool = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), release: vi.fn() }));
vi.mock('../db.js', () => ({ default: pool }));
vi.mock('child_process', () => ({ spawn: vi.fn(), execSync: vi.fn(() => '0\n') }));
vi.mock('../task-router.js', () => ({ getInternalTaskHandler: vi.fn(() => null), getTaskLocation: vi.fn(() => 'us') }));
let startup;
beforeAll(async () => { startup = (await import('../executor.js')).syncOrphanTasksOnStartup; });
beforeEach(() => { pool.query.mockReset(); pool.connect.mockResolvedValue(pool); });

it('启动同步不得把仍由远端持有的正式 QA 作者回队', async () => {
  const fixture = boundAuthor();
  pool.query.mockImplementation(async sql => {
    if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [fixture.child] };
    if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) return { rows: [fixture] };
    if (/UPDATE tasks SET/.test(sql)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const result = await startup();
  expect(result.requeued).toBe(0);
  expect(result.external_skipped).toBe(1);
  expect(pool.query.mock.calls.filter(([sql]) => /UPDATE tasks SET/.test(sql))).toHaveLength(0);
});
