import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { createLinuxOnboardingFlow } from '../../linux-pool/onboarding-flow.js';
import { createOnboardingService } from '../../node-onboarding/service.js';
import { buildProjectSnapshot } from '../../notion-relay-projection.js';

const connectionString = process.env.TEST_DATABASE_URL;
const database = connectionString ? new URL(connectionString).pathname.slice(1) : DB_DEFAULTS.database;
if (database !== 'cecelia_scratch' && !(process.env.CI && database === 'cecelia_test')) throw Error('local scratch only');
const schema = 'worker_lookup_' + randomUUID().replaceAll('-', '');
const db = new pg.Pool({
  ...(connectionString ? { connectionString } : DB_DEFAULTS),
  options: `-c search_path=${schema}`,
});
const project = randomUUID();
const first = randomUUID();
const late = randomUUID();

beforeAll(async () => {
  await db.query(`CREATE SCHEMA ${schema}`);
  await db.query(`
    CREATE TABLE schema_version(version text PRIMARY KEY, description text);
    CREATE TABLE tasks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text, title text,
      task_type text DEFAULT 'dev', project_id uuid, sequence_no int, claimed_by text,
      created_at timestamptz DEFAULT now(), updated_at timestamptz, completed_at timestamptz,
      payload jsonb DEFAULT '{}', result jsonb);
    CREATE INDEX idx_tasks_status ON tasks(status);
    CREATE INDEX idx_tasks_created_at_type ON tasks(created_at,task_type);
    CREATE TABLE system_registry(id uuid PRIMARY KEY, status text, updated_at timestamptz);
    CREATE TABLE decisions(id uuid, topic text, decision text, priority text, created_at timestamptz,
      status text, trigger text, context jsonb);
    INSERT INTO tasks(status,title,created_at,project_id,sequence_no)
      SELECT 'completed',repeat('x',130),now()-i*interval '1 second',
        CASE WHEN i<=3 THEN '${project}'::uuid WHEN i%3=0 THEN gen_random_uuid() END,4-i
      FROM generate_series(1,52579) i;
    INSERT INTO system_registry VALUES ('${first}','active','2019-01-01'), ('${late}','active','2020-01-01');
    ANALYZE tasks;
    ANALYZE system_registry;
  `);
  const migration = new URL('../../../migrations/573_worker_task_lookup.sql', import.meta.url);
  await db.query(readFileSync(migration, 'utf8'));
}, 30000);

afterAll(async () => {
  try { await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  finally { await db.end(); }
});

function scans(plan) {
  return [plan, ...(plan.Plans ?? []).flatMap(scans)].filter(p => p['Relation Name'] === 'tasks');
}

async function checkLookup(run) {
  const plans = [];
  const result = await run({
    connect: () => db.connect(),
    async query(sql, args) {
      if (/^\s*SELECT\b/i.test(sql)) {
        const { rows } = await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ' + sql, args);
        plans.push(...scans(rows[0]['QUERY PLAN'][0].Plan));
      }
      return db.query(sql, args);
    },
  });
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) {
    expect(plan['Node Type']).not.toBe('Seq Scan');
    expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(500);
  }
  return result;
}

async function insertMachine(machine, checked, created, status = 'completed') {
  const state = { machine_registry_id: machine, phase: 'active', identity_checked_at: checked,
    installation_json: JSON.stringify({ receipt: { worker_boot_id: 'boot' } }) };
  await db.query(`INSERT INTO tasks(status,payload,created_at,result)
    VALUES($1,$2,$3,'{"actor":"linux-pool-onboarding"}')`, [status, { linux_onboarding: state }, created]);
}

it('续验按检查时间取最早到期机器，发现迟到任务并排除被新任务覆盖的记录', async () => {
  const checked = [];
  const renew = () => checkLookup(pool => createLinuxOnboardingFlow({
    pool,
    checkIdentity: async state => {
      checked.push(state.machine_registry_id);
      return { worker_boot_id: 'boot' };
    },
  }).renew());
  await insertMachine(first, '2999-01-01', '2020-01-01');
  await renew();
  expect(checked).toEqual([]);
  await insertMachine(first, '2010-01-01', '2021-01-01');
  await insertMachine(late, '2009-01-01', '2015-01-01');
  await renew();
  expect(checked).toEqual([late]);
  await insertMachine(first, null, '2022-01-01', 'failed');
  await renew();
  expect(checked).toEqual([late]);
  await insertMachine(first, null, '2023-01-01');
  await renew();
  expect(checked).toEqual([late, first]);
});

it('空闲对账后仍能找到迟到的终态记录且只对账一次', async () => {
  const reconcile = () => checkLookup(pool => createOnboardingService({ pool }).reconcile());
  expect(await reconcile()).toEqual({ reconciled: 0, errors: 0 });
  const { rows: [row] } = await db.query(`INSERT INTO tasks(status,payload,created_at)
    VALUES ('failed','{"node_onboarding":{}}','2001-01-01') RETURNING id`);
  expect(await reconcile()).toEqual({ reconciled: 1, errors: 0 });
  const { rows } = await db.query('SELECT payload FROM tasks WHERE id=$1', [row.id]);
  expect(rows[0].payload.node_onboarding.reconciled).toBe(true);
  expect(await reconcile()).toEqual({ reconciled: 0, errors: 0 });
});

it('项目快照只读取目标项目并按序号返回', async () => {
  const snapshot = await checkLookup(pool => buildProjectSnapshot(pool, { id: project }));
  expect(snapshot.children.map(task => task.sequence_no)).toEqual([1, 2, 3]);
});
