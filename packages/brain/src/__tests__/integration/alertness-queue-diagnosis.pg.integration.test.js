import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';
import { diagnoseProblem } from '../../alertness/diagnosis.js';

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

  it('退役和已领取任务保留总账，但不触发可领取队列拥塞', async () => {
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload)
      SELECT gen_random_uuid(),'retired','queued','harness_initiative','{}' FROM generate_series(1,65)`);
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,claimed_by)
      VALUES (gen_random_uuid(),'owned','queued','research','{}','owner'),
             (gen_random_uuid(),'ready','queued','research','{}',NULL)`);
    const metrics = await collectMetrics();
    expect(metrics.queueDepth).toMatchObject({ value: 1, status: 'normal', total: 67 });
    expect(Number((await fixture.pool.query('SELECT count(*) FROM tasks')).rows[0].count)).toBe(67);
    const diagnosis = await diagnoseProblem(metrics, Array.from({ length: 3 }, () => ({ metrics })));
    expect(diagnosis.issues).not.toContain('queue_blockage');
  });

  it('可领取任务本身积压时仍触发原有阈值', async () => {
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload)
      SELECT gen_random_uuid(),'ready','queued','research','{}' FROM generate_series(1,65)`);
    const metrics = await collectMetrics();
    expect(metrics.queueDepth).toMatchObject({ value: 65, status: 'danger', total: 65 });
    const diagnosis = await diagnoseProblem(metrics, Array.from({ length: 3 }, () => ({ metrics })));
    expect(diagnosis.issues).toContain('queue_blockage');
  });
});
