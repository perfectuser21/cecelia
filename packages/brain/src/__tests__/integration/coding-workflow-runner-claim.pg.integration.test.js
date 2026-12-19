// 真 PG：迁移 535 允许历史 kind，但现役 HTTP 认领入口必须拒绝已退役的 coding-workflow-runner。
// 其他 kind 保持 COALESCE；rollback 535 去掉该 kind 且保留原有约束。
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import express from 'express';
import request from 'supertest';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';

const state = vi.hoisted(() => ({ pool: null }));
vi.mock('../../db.js', () => ({ default: { query: (...args) => state.pool.query(...args), connect: () => state.pool.connect() } }));
vi.mock('../../domain-detector.js', () => ({ detectDomain: () => ({ domain: 'growth' }) }));
vi.mock('../../task-updater.js', () => ({ blockTask: vi.fn() }));

const options = process.env.TEST_DATABASE_URL ? { connectionString: process.env.TEST_DATABASE_URL } : DB_DEFAULTS;
const database = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL).pathname.slice(1) : DB_DEFAULTS.database;
if (database !== 'cecelia_scratch' && !(process.env.CI && database === 'cecelia_test')) throw Error('local scratch only');
const schema = `cw_runner_claim_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Client(options);
const pool = new pg.Pool({ ...options, options: `-c search_path=${schema}` });
state.pool = pool;
const sql = (rel) => readFileSync(new URL(`../../../migrations/${rel}`, import.meta.url), 'utf8');
const app = express();
app.use(express.json());

beforeAll(async () => {
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE tasks(id UUID PRIMARY KEY, task_type TEXT DEFAULT 'data', claimed_by TEXT, claimed_at TIMESTAMPTZ,
    payload JSONB DEFAULT '{}'::jsonb, result JSONB DEFAULT '{}'::jsonb, status TEXT DEFAULT 'queued',
    executor_kind TEXT CONSTRAINT tasks_executor_kind_check CHECK (executor_kind IN ('headed-session','brain-local')))`);
  await pool.query(`CREATE TABLE task_runs(id UUID PRIMARY KEY,task_id UUID,run_id TEXT,status TEXT,context JSONB,result JSONB,ended_at TIMESTAMPTZ);
    CREATE TABLE task_events(id UUID PRIMARY KEY,task_id UUID,event_type TEXT,payload JSONB);
    CREATE TABLE device_locks(device_name TEXT PRIMARY KEY,locked_by TEXT)`);
  await pool.query(sql('535_coding_workflow_runner_executor_kind.sql'));
  const { default: router } = await import('../../routes/task-tasks.js');
  app.use('/api/brain/tasks', router);
});

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

function claimAs(id, body) {
  return request(app).post(`/api/brain/tasks/${id}/claim`).send(body);
}

const kindOf = async (id) => (await pool.query('SELECT executor_kind FROM tasks WHERE id=$1', [id])).rows[0].executor_kind;

it('退役的 coding-workflow-runner 无法认领任务或覆盖原 headed-session', async () => {
  const id = randomUUID();
  await pool.query("INSERT INTO tasks(id, executor_kind) VALUES($1, 'headed-session')", [id]);
  const res = await claimAs(id, { claimer: 'coding-workflow-runner@h', executor_kind: 'coding-workflow-runner' });
  expect(res.status, JSON.stringify(res.body)).toBe(410);
  expect((await pool.query('SELECT claimed_by FROM tasks WHERE id=$1', [id])).rows[0].claimed_by).toBeNull();
  expect(res.body.error).toBe('executor_kind_retired');
  expect(await kindOf(id)).toBe('headed-session');
});

it('其他 kind 认领行为不变：已有 kind 不覆盖，空 kind 写入请求值或缺省 headed-session', async () => {
  const kept = randomUUID();
  const filled = randomUUID();
  const defaulted = randomUUID();
  await pool.query("INSERT INTO tasks(id, executor_kind) VALUES($1, 'headed-session'), ($2, NULL), ($3, NULL)", [kept, filled, defaulted]);
  await claimAs(kept, { claimer: 'r', executor_kind: 'brain-local' }).expect(200);
  await claimAs(filled, { claimer: 'r', executor_kind: 'brain-local' }).expect(200);
  await claimAs(defaulted, { claimer: 'r' }).expect(200);
  expect(await kindOf(kept)).toBe('headed-session');
  expect(await kindOf(filled)).toBe('brain-local');
  expect(await kindOf(defaulted)).toBe('headed-session');
});

it('rollback 535：coding-workflow-runner 行回落 headed-session，约束去掉该 kind、保留原有值', async () => {
  // 现役认领已拒绝该 kind，需显式模拟历史数据，避免回滚测试对空集通过。
  const legacy = randomUUID();
  await pool.query("INSERT INTO tasks(id, executor_kind) VALUES($1, 'coding-workflow-runner')", [legacy]);
  await pool.query(sql('rollback/535_coding_workflow_runner_executor_kind.down.sql'));
  expect(await kindOf(legacy)).toBe('headed-session');
  await expect(pool.query("INSERT INTO tasks(id, executor_kind) VALUES($1, 'coding-workflow-runner')", [randomUUID()]))
    .rejects.toThrow('tasks_executor_kind_check');
  await pool.query("INSERT INTO tasks(id, executor_kind) VALUES($1, 'brain-local')", [randomUUID()]);
  const left = await pool.query("SELECT count(*)::int AS n FROM tasks WHERE executor_kind = 'coding-workflow-runner'");
  expect(left.rows[0].n).toBe(0);
});
