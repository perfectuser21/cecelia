import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';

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

  it('真实评估将历史总量与启动候选分别写入数据库', async () => {
    await fixture.pool.query(`CREATE TABLE alertness_metrics (id uuid, timestamp timestamptz, metric_type text, metric_value numeric, threshold_status text, alertness_level integer);
      INSERT INTO tasks (id,title,status,task_type,payload)
      SELECT gen_random_uuid(),'retired','queued','harness_initiative','{}' FROM generate_series(1,65);
      INSERT INTO tasks (id,title,status,task_type,payload) VALUES (gen_random_uuid(),'ready','queued','research','{}')`);
    vi.doMock('../../event-bus.js', () => ({ emit: vi.fn() }));
    vi.doMock('../../events/taskEvents.js', () => ({ publishAlertnessChanged: vi.fn() }));
    vi.doMock('../../alertness/escalation.js', () => ({ escalateResponse: vi.fn(async () => null), executeResponse: vi.fn(), getCurrentResponseLevel: vi.fn() }));
    vi.doMock('../../alertness/healing.js', () => ({ applySelfHealing: vi.fn(), getRecoveryStatus: vi.fn(), startRecovery: vi.fn() }));
    const { evaluateAlertness } = await import('../../alertness/index.js');
    await evaluateAlertness();
    const result = await fixture.pool.query(`SELECT metric_type, metric_value::int AS value, threshold_status
      FROM alertness_metrics WHERE metric_type IN ('queueDepth','queueStartCandidates') ORDER BY metric_type`);
    const demand = await fixture.pool.query("SELECT metric_value::int AS value FROM alertness_metrics WHERE metric_type='queueTickDemand'");
    expect(demand.rows).toEqual([{ value: 1 }]);
    expect(result.rows).toEqual([
      { metric_type: 'queueDepth', value: 66, threshold_status: 'danger' },
      { metric_type: 'queueStartCandidates', value: 1, threshold_status: 'normal' },
    ]);
  });
});
