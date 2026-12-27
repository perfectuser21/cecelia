import express from 'express';
import request from 'supertest';
import { expect, it } from 'vitest';
import { registerTaskReadRoutes } from '../../routes/task-read-routes.js';

export function managedDeliveryCases(database, delivery) {
  async function fixture({ rejected = false, count = 1, lease = true } = {}) {
    const db = database();
    const f = await delivery({ exit: { schema_version: 'fleet-coding-inspect/v1', status: 'exited' } });
    const managedRecovery = { claimer: f.legacy.claimed_by, claim_epoch: f.legacy.claimed_at,
      run_id: f.run, head_sha: (await f.task()).result.ship_candidate.head_sha };
    await db.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_rejected'", [f.id]);
    await db.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
      SELECT $1,$2,$3,NOW()-interval '4 minutes' FROM generate_series(1,$4::int)`,
    [f.id, rejected ? 'managed_delivery_rejected' : 'managed_delivery_deferred',
      { code: rejected ? 'VERIFIED_MERGE_GITHUB_MISMATCH' : 'DIRECTOR_RESULT_READ_REQUIRED' }, count]);
    if (lease) await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id,claimed_by,claimed_at,NOW()+interval '1 hour' FROM tasks WHERE id=$1`, [f.id]);
    return { ...f, managedRecovery, recover: options => f.resume({ managedRecovery, ...options }) };
  }

  it.each([
    [{ rejected: true, lease: false }, 'needs_attention', 'VERIFIED_MERGE_GITHUB_MISMATCH'],
    [{ count: 10, lease: false }, 'needs_attention', 'DIRECTOR_RESULT_READ_REQUIRED'],
    [{ count: 1 }, 'exited_pending_delivery', 'DIRECTOR_RESULT_READ_REQUIRED'],
  ])('查询已退出候选保留原状态及交付原因 %j', async (options, state, reason) => {
    const { id, task } = await fixture(options);
    const app = express();
    registerTaskReadRoutes(app, database());
    const before = await task();
    const detail = await request(app).get('/' + id).expect(200);
    const list = await request(app).get('/?status=in_progress').expect(200);
    for (const row of [detail.body, list.body.find(item => item.id === id)]) {
      expect(row).toMatchObject({ status: 'in_progress', managed_delivery: { state, reason,
        lease_valid: options.lease !== false, retry_exhausted: options.count === 10 } });
    }
    expect(await task()).toEqual(before);
  });

  it.each([
    [{ lease: false }, 'LEASE_REQUIRED'], [{ rejected: true }, 'REJECTED'], [{ count: 10 }, 'RETRY_LIMIT'],
  ])('显式和后台恢复都不能越过 %s', async (options, code) => {
    const { recover, resume, inspect, readPr, task } = await fixture(options);
    const before = await task();
    for (const attempt of [recover, resume]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_' + code });
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(readPr).not.toHaveBeenCalled();
    expect(await task()).toEqual(before);
  });

  it('旧进程仍在运行时不触发验收', async () => {
    const { recover, readPr, inspect } = await fixture();
    await expect(recover({ inspect: async input => ({ ...await inspect(input), status: 'running' }) }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EXIT_UNCONFIRMED' });
    expect(readPr).not.toHaveBeenCalled();
  });

  it('并发接续仅验收一次，保留候选并读回交接', async () => {
    const { recover, task, events, inspect, verifyDirector } = await fixture();
    const before = await task();
    const results = await Promise.allSettled([recover(), recover()]);
    expect(results.some(r => r.value?.status === 'completed')).toBe(true);
    expect(inspect).toHaveBeenCalledOnce();
    expect(verifyDirector).toHaveBeenCalledOnce();
    expect(await events('managed_delivery_recovery_attempt')).toHaveLength(1);
    expect(await task()).toMatchObject({ status: 'completed', result: { ship_candidate: before.result.ship_candidate,
      handoff: { verdict: 'PASS' }, ship_terminal: { pending_criteria: [] } } });
  });
}
