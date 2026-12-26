import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, beforeEach, it, expect, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { assertRetiredQaDatabase } from './retired-qa-db-guard.mjs';

assertRetiredQaDatabase(DB_DEFAULTS.database, process.env);
const schema = 'retired_qa_' + randomUUID().replaceAll('-', '');
const pool = new pg.Pool({ ...DB_DEFAULTS, options: `-c search_path=${schema} -c statement_timeout=3000` });
vi.mock('../../db.js', () => ({ default: pool }));
const app = express();
const parent = '7a2beb55-b1d6-469a-9dd5-f39cec273a0c';
const child = '5dc3a089-714f-8716-b38d-fc2ec5f02c4b';
const route = randomUUID(), parentRoute = randomUUID();
const binding = {
  task_id: parent, author_task_id: child, repo: 'perfectuser21/cecelia', pr: 71,
  base: 'a'.repeat(40), head: 'b'.repeat(40), criteria_sha256: '361fed06f0f38173e80dbce2d085fb1154a24ea8892538837c50132eb6d7ad31',
  development_run_id: null, failed_qa_run_id: randomUUID(), criteria: ['原验收项'],
};
const body = { binding, parent_status: 'completed', row_version: 0, reason: '退役补件清理' };
const url = '/api/brain/tasks/' + child;
const cancel = (data = body) => request(app).post(url + '/cancel-retired-qa')
  .set('X-Internal-Token', 'fixture').send(data);
beforeAll(async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture');
  app.use(express.json());
  app.use('/api/brain/tasks', (await import('../../routes/task-tasks.js')).default);
  await pool.query(`CREATE SCHEMA ${schema};
    CREATE TABLE tasks(id uuid PRIMARY KEY, parent_task_id uuid, task_type text, executor_kind text,
      status text, trigger_source text, payload jsonb, result jsonb, claimed_at timestamptz, claimed_by text,
      assigned_to text, driver_heartbeat_at timestamptz, started_at timestamptz DEFAULT now(),
      completed_at timestamptz, updated_at timestamptz DEFAULT now(), row_version int DEFAULT 0,
      status_history jsonb DEFAULT '[]');
    CREATE TABLE task_runs(id uuid, task_id uuid, run_id text, status text, ended_at timestamptz, context jsonb, result jsonb);
    CREATE TABLE task_events(id bigserial, task_id uuid, event_type text, payload jsonb);
    CREATE TABLE work_routing_receipts(id uuid, task_id uuid, source text, source_id text, work_kind text,
      canonical_task_type text, repo text, pipeline text, router_version text, evidence jsonb, supersedes_receipt_id uuid);
    CREATE TABLE headed_task_takeovers(task_id uuid);
    CREATE TABLE task_leases(task_id uuid, released_at timestamptz);
    CREATE TABLE initiative_runs(id uuid, current_task_id uuid, phase text);
    CREATE TABLE kernel_controller_sessions(task_id uuid, status text);
    CREATE TABLE harness_attempts(run_id uuid, status text);
    CREATE TABLE harness_attempt_cleanup_outbox(run_id uuid, status text);
    CREATE TABLE capacity_reservations(task_id uuid, status text);
    CREATE TABLE callback_queue(task_id uuid, run_id text, processed_at timestamptz);
    CREATE TABLE harness_gaps(source_task_id uuid, status text);
    CREATE TABLE harness_gap_dependencies(source_task_id uuid, status text);
    CREATE TABLE task_dependencies(from_task_id uuid, edge_type text, status text);
    CREATE TABLE device_locks(locked_by text, device_name text);`);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE tasks, task_runs, task_events, device_locks, work_routing_receipts,
    headed_task_takeovers, task_leases, initiative_runs, kernel_controller_sessions, capacity_reservations, callback_queue`);
  await pool.query(`INSERT INTO work_routing_receipts VALUES
    ($1,$2,'child',$3,'coding_review','codex_test_gen','cecelia','code_review','work-router-v1',$4,null)`,
  [route, child, 'poteto-qa-case-author:' + child, {
    owner: 'poteto:independent-qa-author', parent_task_id: parent, parent_routing_receipt_id: parentRoute,
    author_task_id: child, development_run_id: null, repo: binding.repo, pr: binding.pr,
    base: binding.base, head: binding.head, criteria_sha256: binding.criteria_sha256,
  }]);
  await pool.query(`INSERT INTO tasks(id,parent_task_id,task_type,executor_kind,status,trigger_source,payload,result)
    VALUES ($1,null,'dev','headed-session','completed','manual',$3,'{"ship_candidate":{"head_sha":"later"}}'),
      ($2,$1,'codex_test_gen','external-worker','queued','child',$4,'{"worker_receipt":{"old":true}}')`,
  [parent, child, { repo: 'cecelia', work_kind: 'coding_mutation', headed_manual: 'true', routing_receipt_id: parentRoute },
    { repo: 'cecelia', work_kind: 'coding_review', requested_task_type: 'codex_test_gen',
      parent_task_id: parent, routing_receipt_id: route, registered_qa_author: binding }]);
});

it('通用删除继续拒绝独立补件', async () => {
  const response = await request(app).delete(url);
  expect(response.body.code).toBe('REGISTERED_QA_AUTHOR_OWNED');
  expect(response.status).toBe(409);
});
it('内部逐单取消排队的退役补件', async () => {
  expect((await cancel()).status).toBe(200);
});

const read = async id => (await pool.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
const events = async () => (await pool.query('SELECT * FROM task_events')).rows;

it.each(['completed', 'failed'])('母单 %s 时精确重放仅记一次，不动母单和历史结果', async status => {
  await pool.query('UPDATE tasks SET status=$2 WHERE id=$1', [parent, status]);
  const original = await read(parent), queued = await read(child);
  const input = { ...body, parent_status: status };
  expect((await cancel(input)).body).toMatchObject({ id: child, status: 'cancelled', replayed: false });
  expect((await cancel(input)).body.replayed).toBe(true);
  expect((await cancel({ ...input, reason: '另一请求' })).status).toBe(409);
  expect(await read(parent)).toEqual(original);
  expect(await read(child)).toMatchObject({
    status: 'cancelled', result: queued.result, payload: queued.payload, started_at: queued.started_at,
    row_version: 1, status_history: [{ from: 'queued', to: 'cancelled', source: 'retired_qa_cancelled' }],
  });
  expect(await events()).toMatchObject([{ task_id: child, event_type: 'retired_qa_cancelled',
    payload: { ...input, actor: 'internal-service' } }]);
});

it('未认证、未配置令牌、批量或不完整请求都拒绝', async () => {
  expect((await request(app).post(url + '/cancel-retired-qa').send(body)).status).toBe(401);
  expect((await cancel([body])).status).toBe(400);
  expect((await cancel({ ...body, binding: { task_id: parent } })).status).toBe(400);
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
  try { expect((await cancel()).status).toBe(401); }
  finally { vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture'); }
  expect((await read(child)).status).toBe('queued');
});

it.each([
  ['子单', { author_task_id: randomUUID() }], ['母单', { task_id: randomUUID() }],
  ['仓库', { repo: 'perfectuser21/other' }], ['候选', { head: 'd'.repeat(40) }],
  ['基线', { base: 'e'.repeat(40) }], ['验收项', { criteria: ['其他'] }],
  ['历史运行', { failed_qa_run_id: randomUUID() }], ['PR', { pr: 72 }],
])('请求的%s不匹配时拒绝', async (_, change) => {
  expect([400, 409]).toContain((await cancel({ ...body, binding: { ...binding, ...change } })).status);
  expect((await read(child)).status).toBe('queued');
  expect(await events()).toEqual([]);
});

it.each([
  "UPDATE tasks SET status='in_progress' WHERE id=$2",
  "UPDATE tasks SET status='failed' WHERE id=$2",
  "UPDATE tasks SET task_type='data' WHERE id=$2",
  "UPDATE tasks SET payload='{}' WHERE id=$2",
  "UPDATE tasks SET parent_task_id=NULL WHERE id=$1",
  "UPDATE tasks SET task_type='dev' WHERE id=$1",
  "UPDATE tasks SET executor_kind='bridge' WHERE id=$1",
  "UPDATE tasks SET status='in_progress' WHERE id=$1",
  "UPDATE tasks SET status='cancelled' WHERE id=$1",
  "UPDATE tasks SET assigned_to='worker' WHERE id=$1",
  "UPDATE tasks SET claimed_by='worker' WHERE id=$1",
  "UPDATE tasks SET claimed_at=now() WHERE id=$1",
  "UPDATE tasks SET driver_heartbeat_at=now() WHERE id=$1",
  "UPDATE tasks SET row_version=1 WHERE id=$1",
  "UPDATE tasks SET payload=payload-'registered_qa_author' WHERE id=$1",
  "UPDATE tasks SET payload=payload||'{\"current_run_id\":\"active\"}' WHERE id=$1",
  "UPDATE work_routing_receipts SET evidence='{}' WHERE task_id=$1",
  "UPDATE work_routing_receipts SET supersedes_receipt_id=id WHERE task_id=$1",
  "UPDATE work_routing_receipts SET source='manual' WHERE task_id=$1",
  "INSERT INTO task_runs(task_id,status) VALUES($1,'failed')",
  "INSERT INTO task_runs(task_id,status,ended_at) VALUES($1,'running',now())",
  "INSERT INTO task_leases(task_id) VALUES($1)",
  "INSERT INTO headed_task_takeovers VALUES($1)",
  "INSERT INTO device_locks(locked_by) VALUES($1)",
  "INSERT INTO capacity_reservations VALUES($1,'reserved')",
  "INSERT INTO callback_queue(task_id) VALUES($1)",
  "INSERT INTO initiative_runs(current_task_id,phase) VALUES($1,'planning')",
  "INSERT INTO kernel_controller_sessions VALUES($1,'active')",
])('现场变化时拒绝且不写审计 %s', async sql => {
  const target = sql.endsWith('$2') ? parent : child;
  await pool.query(sql.replace('$2', '$1'), [target]);
  const before = await read(child);
  expect((await cancel()).status).toBe(409);
  expect(await read(child)).toEqual(before);
  expect(await events()).toEqual([]);
});

it.each([parent, child])('另一事务正在更新 %s 时立即拒绝', async id => {
  const other = await pool.connect();
  try {
    await other.query('BEGIN');
    await other.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [id]);
    expect((await cancel()).status).toBe(409);
    expect(await events()).toEqual([]);
  } finally {
    await other.query('ROLLBACK');
    other.release();
  }
});

it('写审计失败时回滚取消', async () => {
  await pool.query('ALTER TABLE task_events ADD CONSTRAINT reject_event CHECK (false)');
  try {
    expect((await cancel()).status).toBe(500);
    expect((await read(child)).status).toBe('queued');
  } finally {
    await pool.query('ALTER TABLE task_events DROP CONSTRAINT reject_event');
  }
});

it('并发设备占用尚未提交时拒绝，释放后并发重试仅取消一次', async () => {
  const other = await pool.connect();
  try {
    await other.query('BEGIN');
    await other.query('INSERT INTO device_locks(locked_by) VALUES($1)', [child]);
    expect((await cancel()).status).toBe(409);
    expect((await read(child)).status).toBe('queued');
  } finally {
    await other.query('ROLLBACK');
    other.release();
  }
  const responses = await Promise.all([cancel(), cancel()]);
  expect(responses.filter(r => r.body.replayed === false)).toHaveLength(1);
  expect(responses.every(r => [200, 409].includes(r.status))).toBe(true);
  expect(await events()).toHaveLength(1);
});
