import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';
import { diagnoseProblem } from '../../alertness/diagnosis.js';
import { claimTaskWithLease } from '../../lib/task-lease.js';
import { isRetiredDevelopmentTask } from '../../lib/task-type-registry.js';

let fixture;
let collectMetrics;
describe.sequential('告警队列口径', () => {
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
  it('与真实领取入口一致拒绝旧类型、旧标志、已领取和其他协议', async () => {
    const inputs = [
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
    expect(metrics.queueDepth).toMatchObject({ value: 1, total: 7 });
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
    expect((await collectMetrics()).queueDepth).toMatchObject({ value: 0, total: 1 });
    expect((await claimTaskWithLease(fixture.pool, { taskId, claimer: 'test', start: true, leaseSeconds: 60 })).status).toBe(409);
    expect((await claimTaskWithLease(fixture.pool, { taskId, claimer: 'test' })).status).toBe(200);
  });

  it('非法大标志值不退役且不会将原始内容读入采样进程', async () => {
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload)
      SELECT gen_random_uuid(),'large','queued','research',
        jsonb_build_object('coding_workflow',jsonb_build_object('value',repeat('x',5000)||n::text))
      FROM generate_series(1,1000) n`);
    const connect = fixture.pool.connect.bind(fixture.pool);
    let responseBytes = 0;
    vi.spyOn(fixture.pool, 'connect').mockImplementation(async () => {
      const client = await connect();
      const query = client.query.bind(client);
      client.query = async (...args) => {
        const result = await query(...args);
        if (String(args[0]).includes('WITH candidates AS')) responseBytes = Buffer.byteLength(JSON.stringify(result.rows));
        return result;
      };
      return client;
    });
    expect((await collectMetrics()).queueDepth).toMatchObject({ value: 1000, total: 1000 });
    expect(responseBytes).toBeLessThan(10000);
  });

  it('SQL 标志归一化与领取使用的退役判断保持一致', async () => {
    const values = [null, true, false, 'true', 't', 'false', 1, [], { value: 'true' }];
    let expected = 0;
    for (const key of ['coding_workflow', 'harness_mode', 'kernel_continuation']) {
      for (const value of values) {
        const payload = { [key]: value };
        if (!isRetiredDevelopmentTask({ task_type: 'research', payload })) expected++;
        await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload)
          VALUES (gen_random_uuid(),'flags','queued','research',$1)`, [payload]);
      }
    }
    expect((await collectMetrics()).queueDepth).toMatchObject({ value: expected, total: 27 });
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

  it('队列拥塞和高严重度信号通过实际保护链执行紧急制动', async () => {
    await fixture.pool.query(`ALTER TABLE tasks ADD COLUMN priority text, ADD COLUMN trigger_source text, ADD COLUMN error_message text;
      CREATE TABLE alertness_escalations (id uuid PRIMARY KEY, timestamp timestamptz, from_level text, to_level text, trigger_reason text, response_level text, actions_taken jsonb)`);
    await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,priority,trigger_source)
      SELECT gen_random_uuid(),'load','queued','research','{}','P1','manual' FROM generate_series(1,65)`);
    const { rows } = await fixture.pool.query(`INSERT INTO tasks (id,title,status,task_type,payload,priority,trigger_source)
      VALUES (gen_random_uuid(),'auto','queued','data','{}','P1','api') RETURNING id`);
    const metrics = await collectMetrics();
    metrics.errorRate = { value: 100, status: 'danger' };
    const history = Array.from({ length: 4 }, () => ({ metrics: { queueDepth: metrics.queueDepth, errorRate: { value: 0 } } }));
    const diagnosis = await diagnoseProblem(metrics, history);
    expect(diagnosis.issues).toEqual(expect.arrayContaining(['queue_blockage', 'error_spike']));
    expect(diagnosis.severity).toBe('high');
    const emit = vi.fn();
    vi.doMock('../../event-bus.js', () => ({ emit }));
    const { escalateResponse, executeResponse } = await import('../../alertness/escalation.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await escalateResponse(3, diagnosis);
    vi.setSystemTime(new Date('2026-01-01T00:02:01Z'));
    const response = await escalateResponse(3, diagnosis);
    expect(response.level).toBe('emergency_brake');
    const actions = await executeResponse(response);
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'stop_dispatch', success: true }),
      expect.objectContaining({ action: 'cancel_pending', success: true, result: { canceled: 1 } }),
      expect.objectContaining({ action: 'enable_safe_mode', success: true }),
    ]));
    expect(emit).toHaveBeenCalledWith('escalation:stop_dispatch');
    expect(emit).toHaveBeenCalledWith('escalation:safe_mode', { enabled: true });
    const row = await fixture.pool.query('SELECT status,error_message FROM tasks WHERE id=$1', [rows[0].id]);
    expect(row.rows[0]).toEqual({ status: 'paused', error_message: 'escalation_emergency_brake' });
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
    expect(result.rows).toEqual([
      { metric_type: 'queueDepth', value: 66, threshold_status: 'danger' },
      { metric_type: 'queueStartCandidates', value: 1, threshold_status: 'normal' },
    ]);
  });

});
