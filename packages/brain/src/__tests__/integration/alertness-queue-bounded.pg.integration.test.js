import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deviceLockFixture } from '../helpers/headed-device-pg-fixture.js';
import { isRetiredDevelopmentTask } from '../../lib/task-type-registry.js';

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
