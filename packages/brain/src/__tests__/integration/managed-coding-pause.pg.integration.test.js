import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { recoverPausedManagedCodingTask } from '../../lib/managed-coding-pause.js';

const schema = `coding_pause_${randomUUID().replaceAll('-', '')}`;
let admin, db;
const paused = 'escalation_graceful_degrade';
const workspace = 'perfectuser21/zenithjoy-workspace';
const budget = { user: { mode: 'absent' }, managedCoding: { available: true, running: 0, max: 1 } };

beforeAll(async () => {
  expect(['cecelia_scratch', 'cecelia_test']).toContain(DB_DEFAULTS.database);
  admin = new pg.Client(DB_DEFAULTS);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  db = new pg.Pool({ ...DB_DEFAULTS, max: 3, options: `-c search_path=${schema} -c statement_timeout=3000` });
  await db.query(`
    CREATE TABLE tasks (
      id uuid PRIMARY KEY, task_type text, status text, trigger_source text, priority text, error_message text, goal_id uuid,
      title text, updated_at timestamptz DEFAULT now(), status_history jsonb, execution_attempts int DEFAULT 0, result jsonb,
      payload jsonb, claimed_by text, claimed_at timestamptz, started_at timestamptz, executor_kind text, pr_url text, pr_merged_at timestamptz
    );
    CREATE TABLE work_routing_receipts (
      id uuid PRIMARY KEY, task_id uuid, supersedes_receipt_id uuid, router_version text, map_scope_validation_version text,
      work_kind text, canonical_task_type text, pipeline text, orchestrator text, change_kind text, repo text,
      impact_contract_required boolean, evidence jsonb
    );
    CREATE TABLE task_runs (task_id uuid, status text, run_id text, ended_at timestamptz, result jsonb, context jsonb, error_message text);
    CREATE TABLE task_events (task_id uuid, event_type text, payload jsonb);
    CREATE TABLE initiative_runs (current_task_id uuid, orchestrator_version text);
    CREATE TABLE task_leases (task_id uuid, released_at timestamptz);
    CREATE TABLE capacity_reservations (task_id uuid, status text);
    CREATE TABLE headed_task_takeovers (task_id uuid);
  `);
});

afterAll(async () => {
  await db?.end();
  if (admin) {
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  }
});

async function makeTask({ id = randomUUID(), source = paused, reason = paused, attempts = 0, claim = null,
  run = null, executorKind = null, type = 'codex_dev', repo = 'zenithjoy-workspace', baseRepo = workspace } = {}) {
  const receipt = randomUUID(), title = '采用统一开发说明';
  const payload = { repo, base_repo: baseRepo, orchestrator: 'codex-bridge', work_kind: 'coding_mutation',
    routing_receipt_id: receipt, change_kind: 'bugfix', branch: 'cp-workspace-pause-regression', base_sha: 'a'.repeat(40),
    ...(run ? { current_run_id: run } : {}) };
  await db.query(
    `INSERT INTO tasks (id, task_type, status, trigger_source, priority, title, error_message, execution_attempts,
       payload, status_history, claimed_by, executor_kind)
     VALUES ($1,$2,'paused','api','P2',$3,$4,$5,$6,$7,$8,$9)`,
    [id, type, title, reason, attempts, payload, JSON.stringify([{ from:'queued', to:'paused', source }]), claim, executorKind],
  );
  await db.query(
    `INSERT INTO work_routing_receipts VALUES ($1,$2,NULL,'work-router-v1','active-business-node-v1',
       'coding_mutation','codex_dev','agent_development','codex-bridge','bugfix',$3,false,$4)`,
    [receipt, id, repo, { branch: payload.branch, base_sha: payload.base_sha }],
  );
  return id;
}

async function stored(id) {
  return (await db.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
}

it('零容量、团队优先或仍降级时保留原暂停', async () => {
  const id = await makeTask();
  const before = await stored(id);
  const deny = () => { throw Error('must not enter authority'); };
  for (const [slotBudget, level] of [[{ ...budget, managedCoding:{ available:false, running:null, max:0 } }, 'auto_recovery'],
    [{ ...budget, user:{ mode:'team' } }, null], [budget, 'graceful_degrade']]) {
    expect(await recoverPausedManagedCodingTask(db, slotBudget, level, null, { withAuthority: deny })).toBeNull();
  }
  expect(await stored(id)).toEqual(before);
  await db.query("UPDATE tasks SET error_message='leave-paused' WHERE id=$1", [id]);
});

it('并发恢复仅回队一次，原身份和运行字段保留', async () => {
  const id = await makeTask();
  const before = await stored(id);
  let entered = 0, allowBoth;
  const ready = new Promise(resolve => { allowBoth = resolve; });
  const withAuthority = async ({ task }, apply) => {
    expect(task.id).toBe(id);
    entered += 1;
    if (entered === 2) allowBoth();
    await ready;
    return apply({}, db);
  };
  const runs = await Promise.all([0, 1].map(() => recoverPausedManagedCodingTask(db, budget, null, [], { withAuthority })));
  expect(runs.filter(Boolean)).toEqual([id]);
  const after = await stored(id);
  expect(after).toMatchObject({ status:'queued', id, title:before.title, payload:before.payload,
    execution_attempts:0, claimed_by:null, started_at:null, executor_kind:null, error_message:null });
  expect(after.status_history).toEqual([...before.status_history, expect.objectContaining({
    from:'paused', to:'queued', source:'managed_coding_capacity_recovery',
  })]);
  expect(await recoverPausedManagedCodingTask(db, budget, null, null, { withAuthority })).toBeNull();
});

it('授权确认后若空位已经被在途编码占用，原任务保持暂停', async () => {
  const id = await makeTask();
  const busy = randomUUID();
  const withAuthority = async ({ task }, apply) => {
    expect(task.id).toBe(id);
    await db.query("INSERT INTO tasks (id, task_type, status, executor_kind) VALUES ($1,'codex_dev','in_progress','external-worker')", [busy]);
    return apply({}, db);
  };
  expect(await recoverPausedManagedCodingTask(db, budget, null, null, { withAuthority })).toBeNull();
  expect((await stored(id)).status).toBe('paused');
  await db.query("UPDATE tasks SET error_message='leave-paused' WHERE id=$1", [id]);
  await db.query('DELETE FROM tasks WHERE id=$1', [busy]);
});

it('用户暂停、旧执行、活跃领取、路线作废或授权拒绝均保持原样', async () => {
  const user = await makeTask({ source:'operator' });
  const attempted = await makeTask({ attempts:1 });
  const claimed = await makeTask({ claim:'external-codex' });
  const run = await makeTask({ run:randomUUID() });
  const observed = await makeTask();
  await db.query("INSERT INTO task_runs VALUES ($1,'running')", [observed]);
  const leased = await makeTask();
  await db.query('INSERT INTO task_leases VALUES ($1,NULL)', [leased]);
  const older = await makeTask({ type:'dev' });
  const revoked = await makeTask();
  await db.query("UPDATE work_routing_receipts SET router_version='retired' WHERE task_id=$1", [revoked]);
  const denied = await makeTask();
  let checks = 0;
  const withAuthority = async ({task}) => {
    expect(task.id).toBe(denied);
    checks += 1;
    throw Error('execution_grant_denied');
  };
  expect(await recoverPausedManagedCodingTask(db, budget, 'auto_recovery', null, { withAuthority })).toBeNull();
  expect(checks).toBe(1);
  for (const id of [user, attempted, claimed, run, observed, leased, older, revoked, denied]) {
    expect((await stored(id)).status).toBe('paused');
  }
});
