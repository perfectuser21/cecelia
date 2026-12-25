import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';
import { claimTaskWithLease } from '../../lib/task-lease.js';

let fixture;
let collectMetrics;
describe('告警队列口径', { concurrent: false }, () => {
  beforeEach(async () => {
    fixture = await deviceLockFixture();
    const pool = fixture.pool;
    vi.resetModules();
    vi.doMock('../../db.js', () => ({ default: pool, getPoolHealth: () => ({}) }));
    ({ collectMetrics } = await import('../../alertness/metrics.js'));
  });
  afterEach(async () => {
    vi.doUnmock('../../db.js');
    vi.doUnmock('../../event-bus.js');
    vi.doUnmock('../../events/taskEvents.js');
    vi.doUnmock('../../alertness/escalation.js');
    vi.doUnmock('../../alertness/healing.js');
    vi.useRealTimers();
    if (fixture) await fixture.close();
  });

  it('与真实领取入口一致拒绝旧类型、旧标志、已领取和其他协议', async () => {
    const inputs = [
      ['codex_qa', { registered_qa_author: {} }, null, 410],
      ['harness_initiative', {}, null, 410],
      ['research', { coding_workflow: 'true' }, null, 410],
      ['research', { harness_mode: 't' }, null, 410],
      ['research', { kernel_continuation: true }, null, 410],
      ['research', {}, 'another-owner', 409],
      ['research', { commander_protocol: 'commander-v2' }, null, 409],
      ['research', {}, null, 200],
    ];
    const ids = [];
    for (const [type, payload, owner] of inputs) {
      const row = await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,claimed_by)
        VALUES (gen_random_uuid(),'test','queued',$1,$2,$3) RETURNING id`, [type, payload, owner]);
      ids.push(row.rows[0].id);
    }
    const metrics = await collectMetrics();
    expect(metrics.queueDepth).toMatchObject({ value: 1, total: inputs.length, tickDemand: 1 });
    for (let i = 0; i < ids.length; i++) {
      const response = await claimTaskWithLease(fixture.pool, {
        taskId: ids[i], claimer: 'claim-test', start: true, leaseSeconds: 60,
      });
      expect(response.status).toBe(inputs[i][3]);
    }
  });

  it('pending 可被普通领取但不能启动，保留总量且不计启动候选', async () => {
    const { rows } = await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload)
      VALUES (gen_random_uuid(),'pending','pending','research','{}') RETURNING id`);
    const taskId = rows[0].id;
    expect((await collectMetrics()).queueDepth).toMatchObject({ value: 0, total: 1, tickDemand: 1 });
    expect((await claimTaskWithLease(fixture.pool, { taskId, claimer: 'test', start: true, leaseSeconds: 60 })).status).toBe(409);
    expect((await claimTaskWithLease(fixture.pool, { taskId, claimer: 'test' })).status).toBe(200);
  });
});
