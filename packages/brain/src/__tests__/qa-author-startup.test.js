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

it('重启时同批普通任务和旧候选回队，远端作者不回队，已被新 owner 接管的行不覆盖', async () => {
  const active = boundAuthor(), ordinary = boundAuthor(), stale = boundAuthor(), changed = boundAuthor();
  ordinary.child.payload = {};
  ordinary.child.claimed_by = null;
  ordinary.child.executor_kind = 'codex-review';
  stale.parent.result.ship_candidate.head_sha = 'c'.repeat(40);
  const batch = [active, ordinary, stale, changed];
  const rows = new Map(batch.map(({child}) => [child.id, structuredClone(child)]));
  const touched = [];
  pool.query.mockImplementation(async (sql, params) => {
    if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) {
      const snapshot = structuredClone([...rows.values()]);
      Object.assign(rows.get(changed.child.id), {claimed_by:'new-owner',task_version:'43'});
      return {rows:snapshot};
    }
    if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) {
      const [id,version] = params;
      return {rows:rows.get(id).task_version===version ? batch.filter(f=>f.child.id===id) : []};
    }
    if (/UPDATE tasks SET/.test(sql)) {
      const row = rows.get(params[0]);
      expect(sql).toContain('xmin::text = $3');
      if (row.task_version!==params[2]) return {rowCount:0,rows:[]};
      touched.push(row.id);
      row.status='queued';
      return {rowCount:1,rows:[]};
    }
    return {rows:[],rowCount:0};
  });
  const result = await startup();
  expect(result.requeued).toBe(2);
  expect(touched).toEqual([ordinary.child.id,stale.child.id]);
  expect(rows.get(active.child.id)).toEqual(active.child);
  expect(rows.get(changed.child.id)).toMatchObject({status:'in_progress',claimed_by:'new-owner',task_version:'43'});
});
