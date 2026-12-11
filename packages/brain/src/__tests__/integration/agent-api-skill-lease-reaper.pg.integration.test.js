import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { claimAgentApiSkillTask, reapExpiredLeases } from '../../lib/task-lease.js';

let admin, pool, schema;
beforeEach(async () => {
  const { DB_HOST: host, DB_PORT: port, DB_NAME: database, DB_USER: user, DB_PASSWORD: password } = process.env;
  if (!['localhost', '127.0.0.1'].includes(host) || !/^\d+$/.test(port || '') || Number(port) < 1 || Number(port) > 65535 || !user
    || !(database === 'cecelia_scratch' || (process.env.CI === 'true' && database === 'cecelia_test'))) throw Error('仅允许显式指定本机隔离测试库');
  const config = { host, port: Number(port), database, user, password: password || '', connectionTimeoutMillis: 3000 };
  admin = new pg.Client(config);
  await admin.connect();
  if ((await admin.query('SELECT current_database() AS db')).rows[0].db !== database) throw Error('数据库身份不匹配');
  schema = 'agent_reap_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ ...config, max: 6, options: `-c search_path=${schema} -c statement_timeout=5000` });
  await pool.query(`CREATE TABLE tasks(id uuid primary key, tenant_id text, status text default 'queued', task_type text,
    claimed_by text, claimed_at timestamptz, started_at timestamptz, updated_at timestamptz, created_at timestamptz default now(),
    executor_kind text, blocked_at timestamptz, blocked_reason text, blocked_detail jsonb, status_history jsonb default '[]', payload jsonb, result jsonb);
    CREATE TABLE task_runs(id uuid primary key, task_id uuid, run_id text, ended_at timestamptz, context jsonb);
    CREATE TABLE task_leases(task_id uuid primary key, claimer text, source text, on_expire text, lease_seconds int,
      lease_until timestamptz, claimed_at timestamptz, heartbeat_at timestamptz, heartbeat_count int default 0,
      extend_count int default 0, requeue_count int default 0, released_at timestamptz, release_reason text);
    CREATE TABLE device_locks(locked_by text, expires_at timestamptz);
    CREATE TABLE task_events(id uuid default gen_random_uuid(), task_id uuid, event_type text, payload jsonb, created_at timestamptz default now());`);
});
afterEach(async () => {
  try { await pool?.end(); if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
  finally { await admin?.end(); pool = null; admin = null; schema = null; }
});
async function reserved() {
  const id = randomUUID();
  await pool.query("INSERT INTO tasks(id,tenant_id,payload) VALUES($1,'test',$2)", [id, JSON.stringify({ execution_mode: 'agents-api-skill', tenant_id: 'test' })]);
  const claim = await claimAgentApiSkillTask(pool, { claimer: 'worker' });
  const binding = { run_id: randomUUID(), owner: { claimer: claim.claimed_by, claimEpoch: claim.claim_epoch }, state: 'submitted_or_unknown', input: { evidence: 'keep' } };
  await pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, JSON.stringify({ agent_api_skill: binding, other: 'keep' })]);
  await pool.query('INSERT INTO task_runs(id,task_id,run_id,context) VALUES($1,$2,$3,$4)', [randomUUID(), id, binding.run_id, JSON.stringify({ evidence: 'keep' })]);
  await pool.query("UPDATE task_leases SET lease_until=clock_timestamp()-interval '1 minute' WHERE task_id=$1", [id]);
  return { id, binding };
}
const row = async (table, id) => (await pool.query(`SELECT * FROM ${table} WHERE ${table === 'tasks' ? 'id' : 'task_id'}=$1`, [id])).rows[0];
const afterSnapshot = action => ({ connect: () => pool.connect(), query: async (sql, args) => {
  const result = await pool.query(sql, args);
  if (sql.includes('LIMIT 50') && sql.includes('FROM task_leases l LEFT JOIN tasks t')) await action();
  return result;
} });

describe.sequential('Agent API Skill 过期租约', () => {
  it('未结束的预约转入待核查，保留运行证据，恢复后不重发', async () => {
    const { id, binding } = await reserved();
    expect((await reapExpiredLeases(pool)).released).toBe(1);
    expect(await row('tasks', id)).toMatchObject({ status: 'blocked', blocked_reason: 'needs_review', blocked_detail: { reason: 'agent_skill_lease_expired', execution_unknown: true }, result: { agent_api_skill: binding, other: 'keep' } });
    expect(await row('task_runs', id)).toMatchObject({ run_id: binding.run_id, ended_at: null, context: { evidence: 'keep' } });
    expect(await row('task_leases', id)).toMatchObject({ release_reason: 'agent_skill_lease_expired' });
    expect((await row('task_leases', id)).released_at).not.toBeNull();
    await pool.query("UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL WHERE id=$1", [id]);
    expect(await claimAgentApiSkillTask(pool, { claimer: 'restarted' })).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1', [id])).rows[0].n).toBe(1);
  });
  it('超过一批的过期预约不会饿死后续租约', async () => {
    for (let i = 0; i < 51; i++) await reserved();
    expect((await reapExpiredLeases(pool)).released).toBe(50);
    expect((await reapExpiredLeases(pool)).released).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM task_leases WHERE released_at IS NULL')).rows[0].n).toBe(0);
  }, 30000);
  it('扫描后人工暂停保留原原因，过期租约仍释放', async () => {
    const { id } = await reserved();
    await reapExpiredLeases(afterSnapshot(() => pool.query("UPDATE tasks SET status='blocked',blocked_reason='owner_hold',blocked_detail=$2 WHERE id=$1", [id, JSON.stringify({ message: '人工暂停' })])));
    expect(await row('tasks', id)).toMatchObject({ status: 'blocked', blocked_reason: 'owner_hold', blocked_detail: { message: '人工暂停' } });
    expect((await row('task_leases', id)).released_at).not.toBeNull();
  });
  it('释放失败时任务状态和租约一起回滚', async () => {
    const { id } = await reserved();
    await pool.query(`CREATE FUNCTION reject_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'release failed'; END $$;
      CREATE TRIGGER reject_release BEFORE UPDATE OF released_at ON task_leases
      FOR EACH ROW EXECUTE FUNCTION reject_release()`);
    await expect(reapExpiredLeases(pool)).rejects.toThrow('release failed');
    expect((await row('tasks', id)).status).toBe('in_progress');
    expect((await row('task_leases', id)).released_at).toBeNull();
  });
  it('扫描后同一执行者的新租约不受旧快照影响', async () => {
    const { id } = await reserved();
    await reapExpiredLeases(afterSnapshot(async () => {
      await pool.query("UPDATE tasks SET claimed_at=clock_timestamp() WHERE id=$1", [id]);
      await pool.query("UPDATE task_leases SET claimed_at=(SELECT claimed_at FROM tasks WHERE id=$1),lease_until=clock_timestamp()+interval '5 minutes' WHERE task_id=$1", [id]);
    }));
    expect((await row('tasks', id)).status).toBe('in_progress');
    expect((await row('task_leases', id)).released_at).toBeNull();
  });
});
