import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { assertAutoPoolTestDatabase } from '../helpers/auto-pool-test-database.js';
import { DB_DEFAULTS } from '../../db-config.js';
import { createMcpEventService } from '../../lib/mcp-events.js';

const schema = 'mcp_result_' + randomBytes(10).toString('hex');
const pool = new pg.Pool({ ...DB_DEFAULTS, options: `-c search_path=${schema},public` });
const service = createMcpEventService({ pool });
const area_id = randomUUID();
const project_id = randomUUID();
let created = false;

beforeAll(async () => {
  const localScratch = DB_DEFAULTS.database === 'cecelia_scratch' && ['localhost', '127.0.0.1', '/tmp'].includes(DB_DEFAULTS.host);
  if (!localScratch) assertAutoPoolTestDatabase(DB_DEFAULTS);
  await pool.query(`CREATE SCHEMA ${schema}`);
  created = true;
  for (const table of ['areas', 'projects', 'tasks', 'pending_actions']) {
    await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  await pool.query(readFileSync(new URL('../../../migrations/575_mcp_events.sql', import.meta.url), 'utf8'));
  await pool.query("INSERT INTO areas(id,name) VALUES($1,'dedup')", [area_id]);
  await pool.query("INSERT INTO projects(id,name,area_id) VALUES($1,'dedup',$2)", [project_id, area_id]);
});

afterAll(async () => {
  try {
    if (created) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await pool.end();
  }
});

async function task(result = {}) {
  const task_id = randomUUID();
  await pool.query(`INSERT INTO tasks(id,title,task_type,status,project_id,area_id,result)
    VALUES($1,$1::uuid::text,'research','in_progress',$2,$3,$4)`, [task_id, project_id, area_id, result]);
  return task_id;
}

async function subscription(task_id) {
  const id = 'sub_' + randomBytes(20).toString('hex');
  await pool.query(`INSERT INTO mcp_event_subscriptions(id,owner_principal,area_id,project_id,task_id,event_name,
    arguments,url,encrypted_secret,expires_at,verified_at)
    VALUES($1,'fixture',$2,$3,$4,'task.result_ready','{}','https://example.invalid','sealed',NOW()+INTERVAL '1 day',NOW())`,
  [id, area_id, project_id, task_id]);
  return id;
}

const read = (task_id, source_revision) => service.recordReadableResult({ area_id, project_id, task_id, source_revision });
const ready = id => pool.query(`UPDATE tasks SET result='{"summary":"ready"}' WHERE id=$1`, [id]);
async function receipts(id) {
  return (await pool.query(`SELECT e.id,e.data->>'result_state' AS state,
    array_agg(a.subscription_id ORDER BY a.subscription_id) AS subscriptions
    FROM mcp_events e LEFT JOIN mcp_event_delivery_attempts a ON a.event_id=e.id
    WHERE e.task_id=$1 AND e.event_name='task.result_ready' GROUP BY e.id ORDER BY state`, [id])).rows;
}

it('触发器与不同版本并发首读共用事件，每个匹配订阅只投一次，迟订阅首读补投', async () => {
  const id = await task();
  const early = await subscription(id);
  await subscription(await task());
  await expect(read(id, 'before')).rejects.toThrow('task_result_not_readable');
  await ready(id);
  const initial = await receipts(id);
  expect(initial).toEqual([{ id: expect.any(String), state: 'readable', subscriptions: [early] }]);
  const late = await subscription(id);
  const reads = await Promise.all(['7a0b972b', 'new', 'new'].map(version => read(id, version)));
  expect(await receipts(id)).toEqual([{ ...initial[0], subscriptions: [early, late].sort() }]);
  for (const result of reads) expect(result.eventId).toBe(initial[0].id);
  await expect(service.recordReadableResult({ area_id: randomUUID(), project_id, task_id: id, source_revision: 'x' }))
    .rejects.toMatchObject({ status: 403 });
});

it.each(['completed', 'completed_no_pr'])('不同任务独立，readable 与 %s 分开', async status => {
  const id = await task();
  const sub = await subscription(id);
  await ready(id);
  await read(id, 'same');
  await pool.query('UPDATE tasks SET status=$2 WHERE id=$1', [id, status]);
  await read(id, 'same');
  expect(await receipts(id)).toEqual(['completed', 'readable'].map(state => ({ id: expect.any(String), state, subscriptions: [sub] })));
});

it('已有结果没有触发器事件时，并发读取仍只补建一个事件', async () => {
  const id = await task({ summary: 'ready' });
  const sub = await subscription(id);
  await Promise.all(['a', 'b', 'c'].map(version => read(id, version)));
  expect(await receipts(id)).toEqual([{ id: expect.any(String), state: 'readable', subscriptions: [sub] }]);
});

it('历史重复事件已有回执时，重读保留回执且只给新订阅补投', async () => {
  const id = await task();
  await ready(id);
  const [first] = await receipts(id);
  const old = await subscription(id);
  const duplicate = 'evt_' + randomBytes(20).toString('hex');
  await pool.query(`INSERT INTO mcp_events(id,event_name,project_id,task_id,data,source_revision,created_at)
    SELECT $1,event_name,project_id,task_id,data,'old',created_at+INTERVAL '1 second' FROM mcp_events WHERE id=$2`,
  [duplicate, first.id]);
  await pool.query(`INSERT INTO mcp_event_delivery_attempts(subscription_id,event_id,status,attempt_count,http_status,accepted_at)
    VALUES($1,$2,'accepted',1,200,NOW())`, [old, duplicate]);
  const late = await subscription(id);
  expect(await read(id, 'new')).toEqual({ eventId: first.id });
  expect(await receipts(id)).toEqual(expect.arrayContaining([
    { ...first, subscriptions: [late] }, { ...first, id: duplicate, subscriptions: [old] },
  ]));
  expect((await pool.query('SELECT status,http_status FROM mcp_event_delivery_attempts WHERE subscription_id=$1', [old])).rows)
    .toEqual([{ status: 'accepted', http_status: 200 }]);
});
