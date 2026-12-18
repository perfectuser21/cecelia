import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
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

  it('未结算原生所有权与真实启动领取一致受到保护', async () => {
    const id = randomUUID(), runId = randomUUID();
    const request = { task_id: id, run_id: runId, input_digest: 'a'.repeat(64), request_nonce: randomUUID() };
    const host = { machine_id: 'fixture' };
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,result)
      VALUES ($1,'native','queued','research','{}',$2)`, [id, { native_agent: { request, host } }]);
    await fixture.pool.query(`INSERT INTO task_runs (task_id,run_id,status,context)
      VALUES ($1,$2,'running',$3)`, [id, runId, { source: 'native-agent', native_agent: { ...request, host, resource_bound: true } }]);
    expect((await collectMetrics()).queueDepth).toMatchObject({ value: 0, total: 1 });
    expect((await claimTaskWithLease(fixture.pool, { taskId: id, claimer: 'test', start: true, leaseSeconds: 60 })).status).toBe(409);
  });
});
