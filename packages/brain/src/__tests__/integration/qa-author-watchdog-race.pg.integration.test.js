import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { qaAuthorRaceFixture } from '../helpers/qa-author-race-fixture.js';

const boundary = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }));
vi.mock('../../db.js', () => ({ default: boundary }));
vi.mock('child_process', () => ({ spawn: vi.fn(), execSync: vi.fn(() => '0\n') }));
vi.mock('../../task-router.js', () => ({ getInternalTaskHandler: vi.fn(() => null), getTaskLocation: vi.fn(() => 'us') }));
let fixture, db, subject, snapshot, probe, startup, suspects;
beforeAll(async () => {
  const executor = await import('../../executor.js');
  probe = executor.probeTaskLiveness; startup = executor.syncOrphanTasksOnStartup; suspects = executor.suspectProcesses;
});
beforeEach(async () => {
  ({ fixture, db, subject, snapshot } = await qaAuthorRaceFixture());
  const { parent } = subject;
  boundary.query.mockReset(); boundary.connect.mockImplementation(() => db.connect());
  boundary.query.mockImplementation(async (sql, params) => {
    if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [snapshot] };
    if (/SELECT payload, task_type, project_id/.test(sql)) throw new Error('unsafe requeue path reached');
    if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) {
      const response = await db.query(sql, params);
      await db.query('UPDATE tasks SET result=$2 WHERE id=$1',[parent.id,parent.result]);
      return response;
    }
    return { rows: [], rowCount: 0 };
  });
  suspects.clear();
});
afterEach(async () => { suspects.clear(); if (fixture) await fixture.close(); });

describe.sequential('QA 作者父候选并发保护', () => {
  it.each(['probe','probe-error','startup'])('%s 在父候选恢复有效时不得回队或清 owner', async mode => {
    if (mode === 'probe-error') {
      await db.query("UPDATE tasks SET error_message='old error' WHERE id=$1",[subject.child.id]);
      snapshot = (await db.query('SELECT *,xmin::text AS task_version FROM tasks WHERE id=$1',[subject.child.id])).rows[0];
    }
    if (mode.startsWith('probe')) {
      suspects.set(subject.child.id,{ firstSeen: new Date(Date.now()-300000).toISOString(),tickCount:1 });
      await probe();
    } else await startup();
    const row = (await db.query('SELECT status,claimed_by FROM tasks WHERE id=$1',[subject.child.id])).rows[0];
    expect(row).toEqual({ status:'in_progress', claimed_by:subject.child.claimed_by });
  });
});
