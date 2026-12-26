import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { collectManagedMetrics } from '../../lib/managed-run-metrics.js';

let db;

beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
    throw new Error('计量验证只允许 scratch 或 CI 隔离数据库');
  }
  db = new pg.Client({
    database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432), password: process.env.DB_PASSWORD || '',
  });
  await db.connect();
  expect((await db.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  await db.query('BEGIN');
  await db.query(`
    SET LOCAL search_path TO pg_temp;
    CREATE TEMP TABLE tasks (id uuid PRIMARY KEY, task_type text);
    CREATE TEMP TABLE task_runs (task_id uuid, run_id text UNIQUE, context jsonb,
      started_at timestamptz DEFAULT now(), ended_at timestamptz);
    CREATE TEMP TABLE capacity_reservations (id uuid PRIMARY KEY, task_id uuid, owner_kind text,
      owner_key text, status text, released_at timestamptz, confirmed_receipt jsonb);
    CREATE TEMP TABLE task_run_metrics (task_id uuid, run_id text, execution_duration_ms integer,
      peak_rss_mb integer, input_tokens integer, output_tokens integer, cache_read_tokens integer,
      retry_count integer DEFAULT 0, cost_usd numeric, UNIQUE(task_id,run_id));
  `);
});

afterAll(async () => {
  if (!db) return;
  try { await db.query('ROLLBACK'); } finally { await db.end(); }
});

it('受管计量按执行回执落库，重复采集不累加，缺证与跨任务回执不计入', async () => {
  const script = randomUUID();
  const coding = randomUUID();
  await db.query("INSERT INTO tasks VALUES ($1,'script_run'),($2,'codex_dev')",[script,coding]);
  const identity = { task_id:coding, run_id:randomUUID(), repo:'perfectuser21/cecelia',
    machine_id:'us-mac-m4', account_id:'team6', branch:'cp-meter' };
  const launch = { ...identity, status:'accepted', schema_version:'fleet-coding-start/v1' };
  await db.query('INSERT INTO task_runs(task_id,run_id,context) VALUES ($1,$2,$3)',
    [coding,identity.run_id,{coding_launch:launch}]);
  let attempt = 0;
  for (const change of [{},{absent:false},{tombstoned:false},{status:'running'},
    {terminal:{}},{reservation_id:randomUUID()},{owner_key:'foreign'}]) {
    const id = randomUUID();
    const run = `script-${script}-a${++attempt}`;
    const receipt = { reservation_id:id, owner_key:run, status:'cleaned', absent:true, tombstoned:true,
      terminal:{exit_code:0,execution_duration_ms:250,input_tokens:900}, ...change };
    await db.query('INSERT INTO task_runs(task_id,run_id,context) VALUES ($1,$2,$3)',
      [script,run,{source:'script',reservation_id:id,transport:'managed-container'}]);
    await db.query("INSERT INTO capacity_reservations VALUES ($1,$2,'script',$3,'released',now(),$4)",
      [id,script,run,receipt]);
  }

  const receipt = { ...identity, status:'exited', schema_version:'fleet-coding-inspect/v1',
    metrics:{execution_duration_ms:4100,peak_rss_mb:13,input_tokens:80,output_tokens:0,cached_input_tokens:40} };
  await collectManagedMetrics(db,async()=>({...receipt,run_id:randomUUID()}));
  expect((await db.query('SELECT run_id FROM task_run_metrics')).rows).toEqual([{run_id:`script-${script}-a1`}]);
  await db.query('INSERT INTO task_run_metrics(task_id,run_id,peak_rss_mb) VALUES ($1,$2,15)',[coding,identity.run_id]);
  for (let i=0; i<2; i++) await collectManagedMetrics(db,async()=>receipt);
  const { rows } = await db.query('SELECT * FROM task_run_metrics ORDER BY execution_duration_ms');
  expect(rows).toEqual([
    { task_id:script,run_id:`script-${script}-a1`,execution_duration_ms:250,peak_rss_mb:null,
      input_tokens:null,output_tokens:null,cache_read_tokens:null,retry_count:null,cost_usd:null },
    { task_id:coding,run_id:identity.run_id,execution_duration_ms:4100,peak_rss_mb:15,
      input_tokens:40,output_tokens:0,cache_read_tokens:40,retry_count:0,cost_usd:null },
  ]);
});
