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
    if (fixture) await fixture.close();
  });

  it('队列拥塞和高严重度信号通过实际保护链执行紧急制动', async () => {
    await fixture.pool.query(`ALTER TABLE tasks ADD COLUMN priority text, ADD COLUMN trigger_source text, ADD COLUMN error_message text;
      CREATE TABLE alertness_escalations (id uuid PRIMARY KEY, timestamp timestamptz, from_level text, to_level text, trigger_reason text, response_level text, actions_taken jsonb)`);
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,priority,trigger_source)
      SELECT gen_random_uuid(),'load','queued','research','{}','P1','manual' FROM generate_series(1,65)`);
    const { rows } = await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,priority,trigger_source)
      VALUES (gen_random_uuid(),'auto','queued','data','{}','P1','api'),
             (gen_random_uuid(),'scan','queued','script_run','{}','P2','auto') RETURNING id`);
    const metrics = await collectMetrics();
    metrics.errorRate = { value: 100, status: 'danger' };
    const history = Array.from({ length: 4 }, () => ({ metrics: { queueDepth: metrics.queueDepth, errorRate: { value: 0 } } }));
    const diagnosis = await diagnoseProblem(metrics, history);
    expect(diagnosis.issues).toEqual(expect.arrayContaining(['queue_blockage', 'error_spike']));
    expect(diagnosis.severity).toBe('high');
    const emit = vi.fn();
    vi.doMock('../../event-bus.js', () => ({ emit }));
    const { escalateResponse, executeResponse } = await import('../../alertness/escalation.js');
    const initial = await escalateResponse(3, diagnosis, 0);
    expect(initial.level).toBe('graceful_degrade');
    await executeResponse(initial);
    const ids = rows.map(row => row.id);
    const readQueue = () => fixture.pool.query('SELECT status,error_message FROM tasks WHERE id = ANY($1::uuid[])', [ids]);
    expect((await readQueue()).rows).toEqual([
      { status: 'queued', error_message: null },
      { status: 'queued', error_message: null },
    ]);
    const response = await escalateResponse(3, diagnosis, 121_000);
    expect(response.level).toBe('emergency_brake');
    const actions = await executeResponse(response);
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'stop_dispatch', success: true }),
      expect.objectContaining({ action: 'cancel_pending', success: true, result: { canceled: 2 } }),
      expect.objectContaining({ action: 'enable_safe_mode', success: true }),
    ]));
    expect(emit).toHaveBeenCalledWith('escalation:stop_dispatch');
    expect(emit).toHaveBeenCalledWith('escalation:safe_mode', { enabled: true });
    expect((await readQueue()).rows).toEqual([
      { status: 'paused', error_message: 'escalation_emergency_brake' },
      { status: 'paused', error_message: 'escalation_emergency_brake' },
    ]);
  });
});
