import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

});
