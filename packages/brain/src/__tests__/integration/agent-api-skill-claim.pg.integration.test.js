import { afterAll, beforeAll, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { claimAgentApiSkillTask, blockAgentApiSkillClaim } from '../../lib/task-lease.js';
import { createAgentApiSkillScheduler } from '../../agent-api-skill-scheduler.js';

let admin, pool, schema;
beforeAll(async () => {
  const { DB_HOST: host, DB_PORT: port, DB_NAME: database, DB_USER: user, DB_PASSWORD: password } = process.env;
  if (!['localhost', '127.0.0.1'].includes(host)
    || !(database === 'cecelia_scratch' || (process.env.CI === 'true' && database === 'cecelia_test'))
    || !port || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !user) {
    throw Error('仅允许显式配置的本机 scratch 或 CI 隔离数据库');
  }
  const config = { host, port: Number(port), database, user, password: password || '' };
  admin = new pg.Client({ ...config, options: '-c search_path=pg_catalog' });
  await admin.connect();
  const identity = (await admin.query('SELECT current_database() AS db')).rows[0];
  if (identity.db !== database) throw Error('数据库身份不匹配');
  const newSchema = 'agent_claim_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${newSchema}`);
  schema = newSchema;
  pool = new pg.Pool({ ...config, max: 6, options: `-c search_path=${schema} -c statement_timeout=5000` });
  await pool.query(`CREATE TABLE tasks(id uuid primary key, tenant_id text, status text default 'queued', claimed_by text,
    claimed_at timestamptz, started_at timestamptz, updated_at timestamptz, created_at timestamptz default now(),
    executor_kind text, blocked_at timestamptz, blocked_reason text, blocked_detail jsonb, status_history jsonb default '[]', payload jsonb, result jsonb);
    CREATE TABLE task_runs(id uuid primary key, task_id uuid, run_id text, ended_at timestamptz);
    CREATE TABLE task_leases(task_id uuid primary key, claimer text, source text, on_expire text, lease_seconds int,
      lease_until timestamptz, claimed_at timestamptz, heartbeat_at timestamptz, heartbeat_count int default 0,
      extend_count int default 0, released_at timestamptz, release_reason text);
    CREATE TABLE device_locks(locked_by text, expires_at timestamptz);`);
});
afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    try {
      if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin?.end();
    }
  }
});
async function insert(payload = { execution_mode: 'agents-api-skill', tenant_id: 'tenant' }) {
  const id = randomUUID();
  await pool.query('INSERT INTO tasks(id,tenant_id,payload) VALUES($1,$2,$3)', [id, 'tenant', JSON.stringify(payload)]);
  return id;
}
it('并发领取只能有一个租约，返回数据库的精确时间', async () => {
  const id = await insert();
  const claims = await Promise.all([claimAgentApiSkillTask(pool, { claimer: 'a' }), claimAgentApiSkillTask(pool, { claimer: 'b' })]);
  const found = claims.filter(Boolean);
  expect(found).toHaveLength(1);
  const row = (await pool.query('SELECT status,claimed_by,claimed_at::text AS epoch FROM tasks WHERE id=$1', [id])).rows[0];
  expect(row).toMatchObject({ status: 'in_progress', claimed_by: found[0].claimed_by, epoch: found[0].claim_epoch });
  const lease = (await pool.query('SELECT source FROM task_leases WHERE task_id=$1', [id])).rows[0];
  expect(lease.source).toBe('claim');
});
it('预留前人工暂停释放原 claim，恢复后可以重新领取且旧 claim 无权修改', async () => {
  const id = await insert();
  const claim = await claimAgentApiSkillTask(pool, { claimer: 'old' });
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='owner_hold',blocked_detail='{}' WHERE id=$1", [id]);
  expect(await blockAgentApiSkillClaim(pool, claim)).toBe(true);
  expect((await pool.query('SELECT status,blocked_reason,claimed_by FROM tasks WHERE id=$1',[id])).rows[0])
    .toMatchObject({status:'blocked',blocked_reason:'owner_hold',claimed_by:null});
  await pool.query("UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL WHERE id=$1",[id]);
  const next = await claimAgentApiSkillTask(pool,{claimer:'new'});
  expect(next.id).toBe(id);
  expect(await blockAgentApiSkillClaim(pool,claim)).toBe(false);
  expect((await pool.query('SELECT claimed_by FROM tasks WHERE id=$1',[id])).rows[0].claimed_by).toBe('new');
});
it('恢复先于旧 claim 清理时不能误删新 claim', async () => {
  const id=await insert(); const claim=await claimAgentApiSkillTask(pool,{claimer:'old'});
  await pool.query("UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL WHERE id=$1",[id]);
  const next=await claimAgentApiSkillTask(pool,{claimer:'new'});
  expect(next.id).toBe(id); expect(await blockAgentApiSkillClaim(pool,claim)).toBe(false);
  expect((await pool.query('SELECT claimed_by FROM tasks WHERE id=$1',[id])).rows[0].claimed_by).toBe('new');
});
it('租户变化、历史运行和普通任务均不可领取', async () => {
  const wrong = await insert({ execution_mode: 'agents-api-skill', tenant_id: 'other' });
  const prior = await insert();
  const normal = await insert({ execution_mode: 'other', tenant_id: 'tenant' });
  await pool.query('INSERT INTO task_runs(id,task_id,ended_at) VALUES($1,$2,now())', [randomUUID(), prior]);
  expect(await claimAgentApiSkillTask(pool, { claimer: 'x' })).toBeNull();
  const rows = (await pool.query('SELECT status,claimed_by FROM tasks WHERE id=ANY($1::uuid[])', [[wrong, prior, normal]])).rows;
  expect(rows.every(row => row.status === 'queued' && row.claimed_by === null)).toBe(true);
});
it('等待行锁期间改变身份后不能按旧身份领取', async () => {
  const id = await insert();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("UPDATE tasks SET payload=jsonb_set(payload,'{tenant_id}',to_jsonb('other'::text)) WHERE id=$1", [id]);
    expect(await claimAgentApiSkillTask(pool, { claimer: 'x' })).toBeNull();
    await db.query('COMMIT');
    expect(await claimAgentApiSkillTask(pool, { claimer: 'x' })).toBeNull();
  } finally { db.release(); }
});
it('两个调度实例对同一任务最多执行一次', async () => {
  await insert();
  let calls = 0;
  const config = () => ({ enabled: true, apiKey: 'fixture', bundleRoot: '/fixture' });
  const run = async () => { calls++; };
  const a = createAgentApiSkillScheduler({ readConfig: config, run });
  const b = createAgentApiSkillScheduler({ readConfig: config, run });
  await Promise.all([a(pool), b(pool)]);
  for (let i = 0; i < 100 && calls === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(calls).toBe(1);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(calls).toBe(1);
});

it('未来任务不可领取，逾期任务可见阻塞，到期任务可领取', async () => {
  const future = await insert({ execution_mode: 'agents-api-skill', tenant_id: 'tenant', next_run_at: '2099-01-01T00:00:00Z' });
  const expired = await insert({ execution_mode: 'agents-api-skill', tenant_id: 'tenant', scheduled_end: '2000-01-01T00:00:00Z' });
  const due = await insert({ execution_mode: 'agents-api-skill', tenant_id: 'tenant', next_run_at: '2000-01-01T00:00:00Z', scheduled_end: '2099-01-01T00:00:00Z' });
  expect((await claimAgentApiSkillTask(pool, { claimer: 'time-test' })).id).toBe(due);
  const rows = (await pool.query('SELECT id,status,blocked_detail FROM tasks WHERE id=ANY($1::uuid[])', [[future, expired]])).rows;
  expect(rows.find(r => r.id === future).status).toBe('queued');
  expect(rows.find(r => r.id === expired)).toMatchObject({status:'blocked',blocked_detail:{reason:'agent_skill_deadline_expired'}});
});
