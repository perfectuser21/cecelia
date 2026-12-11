import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { dispatchAgentApiSkillDelivery, sweepAgentApiSkillDeliveries } from '../../lib/agent-api-skill-delivery.js';

let admin, pool, schema;
beforeAll(async () => {
  const { DB_HOST: host, DB_PORT: port, DB_NAME: database, DB_USER: user, DB_PASSWORD: password } = process.env;
  if (!['localhost', '127.0.0.1'].includes(host) || !/^\d+$/.test(port ?? '') || !user ||
      !(database === 'cecelia_scratch' || (process.env.CI === 'true' && database === 'cecelia_test'))) {
    throw Error('仅允许显式配置的本机 scratch 或 CI 隔离数据库');
  }
  const config = { host, port: Number(port), database, user, password: password || '' };
  admin = new pg.Client({ ...config, options: '-c search_path=pg_catalog' });
  await admin.connect();
  if ((await admin.query('SELECT current_database() AS db')).rows[0].db !== database) throw Error('数据库身份不匹配');
  schema = 'agent_delivery_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ ...config, max: 6, options: `-c search_path=${schema} -c statement_timeout=5000` });
  await pool.query("CREATE TABLE tasks(id uuid primary key, result jsonb not null, updated_at timestamptz default now())");
});
afterAll(async () => {
  await pool?.end();
  if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin?.end();
});
async function insert(delivery) {
  const id = randomUUID();
  await pool.query('INSERT INTO tasks(id,result) VALUES($1,$2)', [id, JSON.stringify({ agent_api_skill_delivery: delivery })]);
  return id;
}
const read = async id => (await pool.query("SELECT result->'agent_api_skill_delivery' AS d FROM tasks WHERE id=$1", [id])).rows[0].d;
const run = () => ({ state: 'pending', event: { eventType: 'run.finished', source: 'task-run', payload: { runId: 'r' } } });

it('并发扫描只认领一次，调用前可从独立连接读到 executing', async () => {
  const id = await insert({ run: run(), task: { state: 'pending', status: 'completed' } });
  let release, entered;
  const called = new Promise(resolve => { entered = resolve; });
  const emit = vi.fn(async () => {
    expect((await read(id)).run.state).toBe('executing');
    entered(); await new Promise(resolve => { release = resolve; });
    return { delivered: true };
  });
  const hook = vi.fn(async () => ({ delivered: true }));
  const first = dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition: hook });
  await called;
  await dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition: hook });
  expect(hook).not.toHaveBeenCalled();
  release(); await first;
  expect(emit).toHaveBeenCalledTimes(1);
  expect(hook).toHaveBeenCalledTimes(1);
  expect((await read(id)).run.state).toBe('delivered');
});
it('异常不可重发，超时 executing 变 uncertain 且不覆盖并发结算', async () => {
  const id = await insert({ run: run(), task: { state: 'pending', status: 'completed' } });
  const emit = vi.fn(async () => { throw Error('after side effect'); });
  const afterTerminalTransition = vi.fn(async () => ({ delivered: true }));
  await dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition });
  expect(await read(id)).toMatchObject({ run: { state: 'uncertain' }, task: { state: 'pending' } });
  await dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition });
  expect(emit).toHaveBeenCalledTimes(1);
  expect(afterTerminalTransition).not.toHaveBeenCalled();
  const stale = await insert({ run: { ...run(), state: 'executing', token: 'old', started_at_epoch: 1 }, task: null });
  await sweepAgentApiSkillDeliveries(pool, { emit });
  expect((await read(stale)).run.state).toBe('uncertain');
  expect(emit).toHaveBeenCalledTimes(1);
});

it('运行事件超时后迟到成功及并发扫描都不能触发任务接棒', async () => {
  const id = await insert({ run: run(), task: { state: 'pending', status: 'completed' } });
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const emit = vi.fn(async () => { entered(); return await new Promise(resolve => { release = resolve; }); });
  const hook = vi.fn(async () => ({ delivered: true }));
  const first = dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition: hook, timeoutSeconds: 1 });
  await started;
  await dispatchAgentApiSkillDelivery(pool, id, { emit, afterTerminalTransition: hook });
  await first;
  release({ delivered: true });
  await sweepAgentApiSkillDeliveries(pool, { emit, afterTerminalTransition: hook });
  expect(await read(id)).toMatchObject({ run: { state: 'uncertain' }, task: { state: 'pending' } });
  expect(emit).toHaveBeenCalledTimes(1);
  expect(hook).not.toHaveBeenCalled();
});
