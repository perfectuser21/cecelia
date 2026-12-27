import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { seedTask } from './task-lease-pg-fixture.js';
import { setBrainLease } from '../../lib/task-lease.js';
import { readRunnerStatus } from '../integration/runner-status.pg.js';

export function managedExitAutoPoolCases({ fixture, context, calculateSlotBudget }) {

it.each(['failed', 'candidate'])('受管编程 %s 只释放当前、稳定且无执行者的通用占位', async mode => {
  const { countAutoDispatchInProgress, countManagedCodingInProgress } = await import('../../lib/slot-ownership-count.js');
  const run = randomUUID(), branch = 'cp-managed', repo = 'perfectuser21/cecelia';
  const id = await seedTask(fixture().pool, { status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
    claimed_by: 'brain-tick-7', payload: { orchestrator: 'codex-bridge', work_kind: 'coding_mutation',
      current_run_id: run, base_repo: repo, branch } });
  const identity = { task_id: id, run_id: run, machine_id: 'us-mac-m4', account_id: 'team6', branch, repo };
  await fixture().pool.query(`INSERT INTO task_runs(task_id,run_id,context) VALUES($1,$2,$3)`,
    [id, run, { coding_launch: { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' } }]);
  if (mode === 'candidate') {
    await fixture().pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, { ship_candidate: { task_id: id, repo,
      actor: 'prior-owner', stage: 'candidate', schema_version: 1, merged: false, pr_state: 'OPEN' } }]);
  }
  expect(await countAutoDispatchInProgress()).toBe(1);
  const { reconcileManagedCodingExit } = await import('../../lib/managed-coding-exit-reconcile.js');
  const inspect = async () => ({ ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1 });
  expect((await reconcileManagedCodingExit({ pool: fixture().pool, taskId: id }, { inspect, emit: vi.fn() })).status)
    .toBe(mode === 'candidate' ? 'released' : 'failed');
  if (mode === 'failed') {
    expect((await fixture().pool.query('SELECT status FROM tasks WHERE id=$1',[id])).rows[0].status).toBe('blocked');
    await fixture().pool.query("UPDATE tasks SET status='in_progress',blocked_reason=NULL,blocked_at=NULL WHERE id=$1",[id]);
  }
  expect(await countAutoDispatchInProgress()).toBe(0);
  expect((await readRunnerStatus()).zones.taskPool.slots.some(slot => slot.task_id === id)).toBe(false);
  const writer = await fixture().pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0))", [id]);
    expect(await countAutoDispatchInProgress()).toBe(1);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  await fixture().pool.query(`UPDATE task_runs SET result=result #- '{managed_coding_exit,status}'
    #- '{managed_coding_exit,schema_version}' WHERE task_id=$1`, [id]);
  expect(await countManagedCodingInProgress()).toBe(0);
  expect(await countAutoDispatchInProgress()).toBe(0);
  await setBrainLease(fixture().pool, id, 60);
  expect(await countAutoDispatchInProgress()).toBe(1);
  await fixture().pool.query("UPDATE task_leases SET released_at=NOW() WHERE task_id=$1", [id]);
  expect((await calculateSlotBudget()).taskPool.used).toBe(0);
  for (const update of [
    'UPDATE tasks SET updated_at=NOW() WHERE id=$1',
    'UPDATE task_runs SET updated_at=NOW() WHERE task_id=$1',
    'UPDATE task_leases SET heartbeat_at=NOW() WHERE task_id=$1',
  ]) {
    const query = fixture().pool.query.bind(fixture().pool);
    const spy = vi.spyOn(fixture().pool, 'query').mockImplementationOnce(async (...args) => {
      const baseline = await query(...args);
      await query(update, [id]);
      return baseline;
    });
    expect(await countAutoDispatchInProgress()).toBe(1);
    spy.mockRestore();
  }
  context.processes = [{ taskId: randomUUID(), runId: run }];
  expect(await countAutoDispatchInProgress()).toBe(1);
  context.processes = [];
  await fixture().pool.query('INSERT INTO task_runs(task_id,run_id) VALUES($1,$2)', [id, randomUUID()]);
  expect(await countAutoDispatchInProgress()).toBe(1);
  await fixture().pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id<>$2', [id, run]);
  await fixture().pool.query(`UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,account_id}','"team2"') WHERE task_id=$1`, [id]);
  expect(await countAutoDispatchInProgress()).toBe(1);
});

}
