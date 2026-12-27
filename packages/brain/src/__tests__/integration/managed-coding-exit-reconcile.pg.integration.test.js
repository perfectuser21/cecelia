import { managedExitNewCases } from '../helpers/managed-exit-new-cases.js';
import { managedDeliveryCases } from '../helpers/managed-delivery-cases.js';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { reconcileManagedCodingExit } from '../../lib/managed-coding-exit-reconcile.js';
import { createManagedCodingExitReaper } from '../../lib/managed-coding-exit-reaper.js';
import { countManagedCodingInProgress, MANAGED_CODING_LIVE_SQL } from '../../lib/slot-ownership-count.js';

const schema = `coding_exit_${randomUUID().replaceAll('-', '')}`;
const taskId = randomUUID(), runId = randomUUID();
const identity = { task_id: taskId, run_id: runId, repo: 'perfectuser21/zenithjoy-toonflow',
  branch: 'cp-exit-fixture', machine_id: 'us-mac-m4', account_id: 'team6' };
const launch = { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' };
let admin, pool;
vi.mock('../../db.js', () => ({ default: { query: (...args) => pool.query(...args) } }));

beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) throw Error('requires scratch or CI test');
  const config = { database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432), password: process.env.DB_PASSWORD || '' };
  admin = new pg.Client(config);
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...config, options: `-c search_path=${schema}` });
  await pool.query(`CREATE TABLE tasks(id uuid PRIMARY KEY,task_type text,status text,executor_kind text,claimed_by text,
    claimed_at timestamptz,completed_at timestamptz,updated_at timestamptz,error_message text,
    blocked_reason text,blocked_at timestamptz,blocked_until timestamptz,blocked_detail jsonb,payload jsonb,result jsonb);
    CREATE TABLE task_runs(id uuid DEFAULT gen_random_uuid(),task_id uuid,run_id text UNIQUE,status text,
      started_at timestamptz DEFAULT NOW(),ended_at timestamptz,updated_at timestamptz,error_message text,result jsonb,context jsonb);
    CREATE TABLE task_events(id uuid DEFAULT gen_random_uuid(),task_id uuid,event_type text,payload jsonb,created_at timestamptz DEFAULT NOW());
    CREATE TABLE device_locks(locked_by text,device_name text)`);
  await pool.query(`ALTER TABLE tasks ADD COLUMN pr_url text, ADD COLUMN pr_status text, ADD COLUMN pr_merged_at timestamptz,
    ADD COLUMN project_id uuid, ADD COLUMN description text, ADD COLUMN review_status text, ADD COLUMN reviewed_by text`);
  await pool.query(`CREATE TABLE callback_queue(task_id uuid,processed_at timestamptz);
    CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text);
    CREATE TABLE task_leases(task_id uuid,released_at timestamptz,claimer text,claimed_at timestamptz,source text DEFAULT 'claim',lease_until timestamptz);
    ALTER TABLE tasks ADD title text, ADD priority text, ADD area_id uuid, ADD created_at timestamptz DEFAULT NOW()`);
  await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker','owner',NOW(),$2,'{}')`,
  [taskId, { base_repo: identity.repo, branch: identity.branch, current_run_id: runId }]);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
    [taskId, runId, { coding_launch: launch }]);
});

afterAll(async () => {
  if (pool) await pool.end();
  if (admin) { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); }
});

it('并发对账同一已退出运行，仅提交一次终态和回执', async () => {
  let inspected = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  const inspect = vi.fn(async () => {
    if (++inspected === 2) release();
    await ready;
    return { ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null };
  });
  const emit = vi.fn();
  const outputs = await Promise.all([
    reconcileManagedCodingExit({ pool, taskId }, { inspect, emit }),
    reconcileManagedCodingExit({ pool, taskId }, { inspect, emit }),
  ]);
  expect(outputs.filter(x => x.status === 'failed')).toHaveLength(1);
  const task = (await pool.query('SELECT status,result,claimed_by FROM tasks WHERE id=$1', [taskId])).rows[0];
  expect(task).toEqual({ status: 'blocked', claimed_by: 'owner', result: {} });
  const run = (await pool.query('SELECT status,ended_at,result FROM task_runs WHERE run_id=$1', [runId])).rows[0];
  expect(run).toMatchObject({ status: 'failed',
    result: { managed_coding_exit: { task_id: taskId, run_id: runId, exit_code: 1, claimed_by: 'owner' } } });

  expect(run.ended_at).not.toBeNull();
  expect((await pool.query('SELECT count(*)::int AS n FROM task_events WHERE task_id=$1', [taskId])).rows[0].n).toBe(1);
  expect(emit).toHaveBeenCalledTimes(1);
});

it('远端核验期间任务已换运行时，不能终结旧运行或当前任务', async () => {
  const id = randomUUID(), oldRun = randomUUID(), nextRun = randomUUID();
  const oldIdentity = { ...identity, task_id: id, run_id: oldRun };
  await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker','owner',NOW(),$2,'{}')`,
  [id, { base_repo: identity.repo, branch: identity.branch, current_run_id: oldRun }]);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
    [id, oldRun, { coding_launch: { ...launch, ...oldIdentity } }]);
  const inspect = async () => {
    await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($2::text)) WHERE id=$1", [id, nextRun]);
    return { ...oldIdentity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null };
  };
  expect(await reconcileManagedCodingExit({ pool, taskId: id }, { inspect, emit: vi.fn() })).toEqual({ status: 'changed' });
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1', [id])).rows[0].status).toBe('in_progress');
  expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1', [oldRun])).rows[0].status).toBe('running');
  expect((await pool.query('SELECT count(*)::int AS n FROM task_events WHERE task_id=$1', [id])).rows[0].n).toBe(0);
});

it('跨仓五个占位中四个确认退出，只保留在途占位和全部交付上下文', async () => {
  const ids = [];
  const active = randomUUID();
  for (const [index, repo] of ['cecelia', 'zenithjoy-workspace', 'zenithjoy-toonflow', 'cecelia', 'cecelia'].entries()) {
    const id = index === 4 ? active : randomUUID();
    ids.push(id);
    const run = randomUUID();
    const start = { ...launch, repo: 'perfectuser21/' + repo, task_id: id, run_id: run };
    const result = index < 3 ? { ship_candidate: { task_id: id, run_id: run, repo: start.repo }, pending: ['验收'] } : {};
    await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
      VALUES($1,'codex_dev','in_progress','external-worker','owner',NOW()-interval '5 minutes',$2,$3)`,
    [id, { repo, base_repo: start.repo, branch: start.branch, current_run_id: run }, result]);
    await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
      [id, run, { coding_launch: start }]);
  }
  const tasks = async () => (await pool.query('SELECT * FROM tasks WHERE id=ANY($1) ORDER BY id', [ids])).rows;
  const slots = async () => (await pool.query(`SELECT id FROM tasks WHERE id=ANY($1) AND ${MANAGED_CODING_LIVE_SQL}`, [ids])).rows;
  const before = await tasks();
  expect(await slots()).toHaveLength(5);
  const occupied = await countManagedCodingInProgress();
  expect(occupied).toBeGreaterThanOrEqual(5);
  const inspect = async ({ pool: db, ...fields }) => ({ ...fields, schema_version: 'fleet-coding-inspect/v1',
    status: fields.task_id === active ? 'running' : 'exited', exit_code: fields.task_id === active ? null : 1 });
  const reap = createManagedCodingExitReaper({ reconcile: args => reconcileManagedCodingExit(args, { inspect, emit: vi.fn() }) });
  await Promise.all([reap(pool), reap(pool)]);
  await reap(pool);
  expect(await slots()).toEqual([{ id: active }]);
  expect(await countManagedCodingInProgress()).toBe(occupied - 4);
  const after = await tasks();
  expect(after.find(t => t.id === ids[3])).toMatchObject({ status: 'blocked', error_message: 'managed_coding_worker_exited' });
  expect(after.filter(t => t.id !== ids[3])).toEqual(before.filter(t => t.id !== ids[3]));
  const { rows } = await pool.query('SELECT task_id,status,ended_at,result FROM task_runs WHERE task_id=ANY($1)', [ids]);
  for (const [index, id] of ids.entries()) {
    const run = rows.find(row => row.task_id === id);
    if (index === 3) expect(run.status).toBe('failed');
    else expect(run).toMatchObject({ status: 'running', ended_at: null });
    if (id === active) expect(run.result).toEqual({});
    else expect(run.result.managed_coding_exit).toMatchObject({ task_id: id, exit_code: 1 });
  }
  await pool.query('UPDATE tasks SET claimed_at=NOW() WHERE id=$1', [ids[0]]);
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($2::text)) WHERE id=$1", [ids[1], randomUUID()]);
  expect((await slots()).map(row => row.id).sort()).toEqual([active, ids[0], ids[1]].sort());
  expect((await pool.query('SELECT * FROM task_events WHERE task_id=ANY($1)', [ids])).rows).toHaveLength(4);
});

async function seedRun(status, replaced = false) {
  const id = randomUUID(), run = randomUUID(), current = replaced ? randomUUID() : run;
  await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,payload,result)
    VALUES($1,'codex_dev',$2,'external-worker',$3,$4)`,
  [id, status, { base_repo: identity.repo, branch: identity.branch, current_run_id: current },
    { ship_candidate: { current_run_id: current } }]);
  for (const key of new Set([run, current])) {
    await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result)
      VALUES($1,$2,'running',$3,$4)`, [id, key, { coding_launch: { ...launch, task_id: id, run_id: key } },
      { artifacts: ['proof'], evidence: 'keep' }]);
  }
  return { id, run, current };
}

function signedReaper(reply, emit = vi.fn(), recover = vi.fn()) {
  const token = randomUUID();
  const inspect = async ({ pool: db, ...fields }) => {
    const { inspectCodingLaunch } = await import('../../execution-directory/coding-worker.js');
    const request = { ...fields, request_nonce: randomUUID() };
    const { invalid, ...changes } = await reply(fields);
    const receipt = { ...request, schema_version: 'fleet-coding-inspect/v1', status: 'exited',
      ...(changes.status === 'running' ? {} : { exit_code: 0, signal: null }), ...changes };
    const signature = createHmac('sha256', invalid ? randomUUID() : token).update(JSON.stringify(receipt)).digest('hex');
    return inspectCodingLaunch({ endpoint: 'https://worker.fixture', identity: request, token,
      fetchFn: async () => new Response(JSON.stringify({ receipt, signature })) });
  };
  return createManagedCodingExitReaper({ inspect, emit, reconcile: vi.fn(), recover });
}

it('巡检并发结算终态和已被替换的旧运行，保留任务、证据和当前候选', async () => {
  const done = await seedRun('completed'), old = await seedRun('in_progress', true);
  const pending = await seedRun('in_progress');
  const snapshot = async () => (await pool.query('SELECT * FROM tasks ORDER BY id')).rows;
  const before = await snapshot(), emit = vi.fn();
  const reap = signedReaper(({ run_id }) => ({ exit_code: run_id === old.run ? 7 : 0 }), emit);
  await Promise.all([reap(pool), reap(pool)]);
  await reap(pool);
  expect(await snapshot()).toEqual(before);
  for (const [key, status, code] of [[done.run, 'success', 0], [old.run, 'failed', 7],
    [old.current, 'running'], [pending.run, 'running']]) {
    const { rows: [row] } = await pool.query('SELECT * FROM task_runs WHERE run_id=$1', [key]);
    expect(row.status).toBe(status);
    expect(row.ended_at === null).toBe(status === 'running');
    expect(row.result).toMatchObject({ artifacts: ['proof'], evidence: 'keep' });
    if (code !== undefined) expect(row.result.managed_coding_exit).toMatchObject({ run_id: key, exit_code: code });
    else expect(row.result.managed_coding_exit).toBeUndefined();
  }
  expect(emit).toHaveBeenCalledTimes(2);
  expect((await pool.query('SELECT * FROM task_events WHERE task_id=ANY($1)', [[done.id, old.id]])).rows).toHaveLength(2);
});

it('旧运行未确认时保留 Director 候选，结算后走真实交付核验且不留下永久拒绝', async () => {
  const { id, run, current } = await seedRun('in_progress', true);
  await pool.query('INSERT INTO callback_queue(task_id) VALUES($1)', [id]);
  const { rows: [task] } = await pool.query(`UPDATE tasks SET claimed_by='owner',claimed_at=NOW()-interval '5 minutes',
    payload=payload||'{"director_request":true}'::jsonb,result=$2 WHERE id=$1 RETURNING claimed_at::text`,
  [id, { ship_candidate: { task_id: id, actor: 'owner', current_run_id: current } }]);
  const receipt = { ...identity, task_id: id, run_id: current, schema_version: 'fleet-coding-inspect/v1',
    status: 'exited', exit_code: 1, signal: null, claimed_by: 'owner', claimed_at: task.claimed_at,
    observed_at: new Date().toISOString(), retry_safe: false };
  await pool.query('UPDATE task_runs SET result=$2 WHERE run_id=$1', [current, { managed_coding_exit: receipt }]);
  const { reconcileVerifiedMerge } = await import('../../lib/verified-merge-reconciliation.js');
  const recover = vi.fn(reconcileVerifiedMerge);
  let exited = false;
  const reap = signedReaper(({ run_id }) => run_id === run && exited ? {} : { status: 'running' }, vi.fn(), recover);
  const events = async () => (await pool.query('SELECT event_type,payload FROM task_events WHERE task_id=$1', [id])).rows;
  await reap(pool);
  expect(await events()).toEqual([]);
  exited = true;
  await reap(pool);
  expect(recover).toHaveBeenCalledOnce();
  expect(await events()).toEqual(expect.arrayContaining([
    expect.objectContaining({ event_type: 'managed_coding_exit_settled' }),
    { event_type: 'managed_delivery_deferred', payload: { code: 'VERIFIED_MERGE_MANAGED_CALLBACK_PENDING' } },
  ]));
  expect(await events()).toHaveLength(2);
});

it('签名错误、运行身份冲突、仍在途、无退出码和核验期间切换任务均不结算', async () => {
  const cases = [{ invalid: true }, { run_id: randomUUID() }, { status: 'running' }, { exit_code: null }, {}];
  const fixtures = await Promise.all(cases.map(() => seedRun('completed')));
  const inspected = new Set();
  const reap = signedReaper(async ({ task_id }) => {
    inspected.add(task_id);
    const index = fixtures.findIndex(x => x.id === task_id);
    if (index === 4) await pool.query("UPDATE tasks SET status='in_progress' WHERE id=$1", [task_id]);
    return cases[index];
  });
  await reap(pool);
  const ids = fixtures.map(x => x.id);
  expect(ids.every(id => inspected.has(id))).toBe(true);
  expect((await pool.query("SELECT * FROM task_runs WHERE task_id=ANY($1) AND status='running' AND ended_at IS NULL", [ids])).rows).toHaveLength(5);
  expect((await pool.query('SELECT * FROM task_events WHERE task_id=ANY($1)', [ids])).rows).toHaveLength(0);
});

it('当前运行回退、启动记录冲突和缺少替换行均不能作为已交接证据', async () => {
  const changed = await seedRun('in_progress', true);
  const conflict = await seedRun('in_progress', true);
  const missing = await seedRun('in_progress', true);
  await pool.query("UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,task_id}',to_jsonb($1::text)) WHERE run_id=$2",
    [changed.id, conflict.current]);
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($1::text)) WHERE id=$2",
    [randomUUID(), missing.id]);
  const inspected = [];
  await signedReaper(async ({ run_id }) => {
    inspected.push(run_id);
    if (run_id === changed.run) await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($1::text)) WHERE id=$2",
      [changed.run, changed.id]);
    return { exit_code: 1 };
  })(pool);
  expect(inspected).toContain(changed.run);
  expect(inspected).not.toContain(conflict.run);
  expect(inspected).not.toContain(missing.run);
  const ids = [changed.id, conflict.id, missing.id];
  expect((await pool.query("SELECT * FROM task_runs WHERE task_id=ANY($1) AND status='running'", [ids])).rows).toHaveLength(6);
});

it('一页无法确认的旧运行不会阻塞后页', async () => {
  const fixtures = await Promise.all(Array.from({ length: 11 }, () => seedRun('completed')));
  const seen = new Set();
  const reap = signedReaper(({ run_id }) => {
    seen.add(run_id);
    return { exit_code: null };
  });
  await reap(pool);
  expect(seen.size).toBeLessThanOrEqual(10);
  await reap(pool);
  expect(fixtures.every(x => seen.has(x.run))).toBe(true);
});

async function legacyDelivery({ complete = true, exit = {} } = {}) {
  const id = randomUUID(), run = randomUUID();
  const fields = { ...identity, task_id: id, run_id: run, repo: 'perfectuser21/cecelia' };
  const candidate = { task_id: id, current_run_id: run, actor: 'brain-tick-7',
    repo: fields.repo, head_sha: 'a'.repeat(40), pr_url: 'https://github.com/perfectuser21/cecelia/pull/41',
    schema_version: 1, stage: 'candidate', pr_number: 41, pr_state: 'OPEN', merged: false };
  const { coding_pathway_selection: selection } = codingReceipt(id);
  selection.actor = candidate.actor;
  const digest = 'c'.repeat(64);
  candidate.dod_evidence = complete ? { [selection.acceptance[0]]: digest } : {};
  candidate.evidence = [{ verifier: 'independent', head_sha: candidate.head_sha, base_sha: 'b'.repeat(40),
    path: '/tmp/verifier', result: 'PASS', command: 'node --test', sha256: digest }];
  const { rows: [claim] } = await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker','brain-tick-7',NOW()-interval '1 hour',$2,$3)
    RETURNING claimed_by,claimed_at::text AS claimed_at`,
  [id, { repo: 'cecelia', work_kind: 'coding_mutation', base_sha: 'b'.repeat(40), base_repo: fields.repo,
    branch: fields.branch, current_run_id: run, director_request: true }, { ship_candidate: candidate, coding_pathway_selection: selection }]);
  const legacy = { ...fields, ...claim, exit_code: 1, signal: null, retry_safe: false, observed_at: new Date(Date.now() - 600_000).toISOString(), ...exit };
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,$4)`,
    [id, run, { coding_launch: { ...launch, ...fields } }, { managed_coding_exit: legacy }]);
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
    VALUES($1,'managed_coding_exit_reconciled',$2,NOW()-interval '10 minutes')`, [id, legacy]);
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
    VALUES($1,'managed_delivery_rejected',$2,NOW()-interval '5 minutes')`,
  [id, { code: 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID' }]);
  const inspect = vi.fn(async () => ({ ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null }));
  const { reconcileVerifiedMerge } = await import('../../lib/verified-merge-reconciliation.js');
  const readPr = vi.fn(async () => ({ url: candidate.pr_url, state: 'MERGED', headRefOid: candidate.head_sha,
    mergeCommit: { oid: 'd'.repeat(40) }, mergedAt: '2026-12-01T10:40:49Z' }));
  const verifyDirector = vi.fn(async () => ({ director_delivery: { task_id: id } }));
  const resume = (options = {}) => reconcileVerifiedMerge({ pool, taskId: id, managedDelivery: true, inspect,
    readPr, verifyDirector, verifyDelivery: async () => true, terminalHook: vi.fn(), ...options });
  const task = async () => (await pool.query('SELECT status,result FROM tasks WHERE id=$1', [id])).rows[0];
  const events = async type => (await pool.query('SELECT payload FROM task_events WHERE task_id=$1 AND event_type=$2', [id, type])).rows;
  return { id, run, fields, inspect, legacy, resume, task, events, readPr, verifyDirector };
}

it('旧退出记录经同一 Worker 复核后仍须通过交付证据门', async () => {
  const { resume, inspect, fields, readPr, task } = await legacyDelivery({ complete: false });
  await expect(resume()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_EVIDENCE_INVALID' });
  expect(inspect).toHaveBeenCalledWith({ pool, ...fields });
  expect(readPr).not.toHaveBeenCalled();
  expect((await task()).status).toBe('in_progress');
});

it('独立验收、合并与 Director 均通过才结单，重放保留旧退出与拒绝', async () => {
  const { resume, inspect, run, legacy, task, events, verifyDirector } = await legacyDelivery();
  await expect(resume()).resolves.toMatchObject({ status: 'completed', replay: false });
  await expect(resume()).resolves.toMatchObject({ status: 'completed', replay: true });
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(verifyDirector).toHaveBeenCalledTimes(1);
  expect(await task()).toMatchObject({ status: 'completed', result: { verified_merge_reconciliation: { legacy_exit_reverified: true },
    handoff: { verdict: 'PASS' }, ship_terminal: { pending_criteria: [] } } });
  expect((await pool.query('SELECT result FROM task_runs WHERE run_id=$1', [run])).rows[0].result.managed_coding_exit).toEqual(legacy);
  expect(await events('managed_delivery_rejected')).toEqual([{ payload: { code: 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID' } }]);
  expect(await events('verified_merge_reconciled')).toHaveLength(1);
});

it.each([
  { schema_version: 'fleet-coding-inspect/v1' }, { status: 'exited' }, { status: null },
  { exit_code: 0 }, { claimed_by: 'another' }, { retry_safe: true }, { signal: 'invalid' },
])('拒绝非法或仅缺一项的退出记录 %j', async exit => {
  const { resume, inspect, task } = await legacyDelivery({ exit });
  await expect(resume()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID' });
  expect(inspect).not.toHaveBeenCalled();
  expect((await task()).status).toBe('in_progress');
});

it.each([
  { task_id: randomUUID() }, { run_id: randomUUID() }, { machine_id: 'other' }, { account_id: 'team5' },
  { branch: 'cp-other' }, { repo: 'perfectuser21/other' }, { status: 'running' },
  { schema_version: 'unknown' }, { signal: 'SIGTERM' }, { exit_code: 2 },
])('签名响应与原退出不一致时拒绝交付 %j', async patch => {
  const { resume, inspect, readPr, task } = await legacyDelivery();
  await expect(resume({ inspect: async input => ({ ...await inspect(input), ...patch }) }))
    .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID' });
  expect(inspect).toHaveBeenCalledOnce();
  expect(readPr).not.toHaveBeenCalled();
  expect((await task()).status).toBe('in_progress');
});

it.each([
  "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb(repeat('7',40))) WHERE id=$1",
  "UPDATE tasks SET claimed_at=now() WHERE id=$1",
  "UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,status}','\"already_accepted\"') WHERE task_id=$1",
  "UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,exit_code}','2') WHERE task_id=$1",
  "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
  "INSERT INTO callback_queue(task_id) VALUES($1)",
  "INSERT INTO task_leases(task_id,claimer) VALUES($1,'other')",
  "INSERT INTO task_runs(task_id,run_id,status) VALUES($1,'other','running')",
])('验签期间现场变动必须阻断终态写入 %s', async sql => {
  const { id, resume, inspect, task, events } = await legacyDelivery();
  await expect(resume({ inspect: async input => {
    await pool.query(sql, [id]);
    return inspect(input);
  } })).rejects.toMatchObject({ code: expect.stringMatching(/^VERIFIED_MERGE_(MANAGED_|SNAPSHOT_CHANGED)/) });
  expect(inspect).toHaveBeenCalledOnce();
  expect((await task()).status).toBe('in_progress');
  expect(await events('verified_merge_reconciled')).toHaveLength(0);
});

it('并发扫描只预约一次，签名不可用时退避且跨重启受限', async () => {
  const { createLegacyManagedDeliveryReaper } = await import('../../lib/legacy-managed-delivery.js');
  const { id, task, events } = await legacyDelivery();
  const inspect = vi.fn(async () => { throw new Error('signature_invalid'); });
  const scan = () => createLegacyManagedDeliveryReaper({ inspect })(pool);
  await Promise.all([scan(), scan()]);
  await scan();
  expect(inspect).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 3; i++) {
    await pool.query(`UPDATE task_events SET created_at=NOW()-interval '3 minutes'
      WHERE task_id=$1 AND event_type IN ('legacy_managed_delivery_attempt','managed_delivery_deferred')`, [id]);
    await scan();
  }
  expect(inspect).toHaveBeenCalledTimes(3);
  expect(await events('legacy_managed_delivery_attempt')).toHaveLength(3);
  expect((await task()).status).toBe('in_progress');
});

it.each([
  [{ readPr: async () => ({ state: 'OPEN' }) }, 'VERIFIED_MERGE_GITHUB_MISMATCH'],
  [{ verifyDelivery: async () => false }, 'VERIFIED_MERGE_GITHUB_MISMATCH'],
  [{ verifyDirector: async () => null }, 'DIRECTOR_DELIVERY_MISSING'],
])('旧回执复核不替代外部交付门 %#', async (options, code) => {
  const { resume, inspect, task } = await legacyDelivery();
  await expect(resume(options)).rejects.toMatchObject({ code });
  expect(inspect).toHaveBeenCalledOnce();
  expect((await task()).status).toBe('in_progress');
});

it('冷却后仍不能把上次复核预约用于变化的候选', async () => {
  const { id, resume, task, inspect } = await legacyDelivery();
  await expect(resume({ readPr: async () => { throw Error('offline'); } }))
    .rejects.toMatchObject({ code: 'VERIFIED_MERGE_GITHUB_UNAVAILABLE' });
  await pool.query(`UPDATE task_events SET created_at=NOW()-interval '3 minutes'
    WHERE task_id=$1 AND event_type IN ('legacy_managed_delivery_attempt','managed_delivery_deferred')`, [id]);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb(repeat('9',40))) WHERE id=$1", [id]);
  await expect(resume()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_LEGACY_RECHECK_UNAVAILABLE' });
  expect(inspect).toHaveBeenCalledOnce();
  expect((await task()).status).toBe('in_progress');
});

it('旧运行未结算时巡检不追加永久拒绝，也不占用复核次数', async () => {
  const { createLegacyManagedDeliveryReaper } = await import('../../lib/legacy-managed-delivery.js');
  const { id, events, inspect } = await legacyDelivery();
  await pool.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,$2,'running')", [id, randomUUID()]);
  await createLegacyManagedDeliveryReaper({ inspect })(pool);
  expect(await events('managed_delivery_rejected')).toHaveLength(1);
  expect(await events('legacy_managed_delivery_attempt')).toHaveLength(0);
  expect(inspect).not.toHaveBeenCalled();
});

it('交付证据尚未关联时不消耗历史复核次数，也不追加永久拒绝', async () => {
  const { createLegacyManagedDeliveryReaper } = await import('../../lib/legacy-managed-delivery.js');
  const { id, events, inspect, task } = await legacyDelivery({ complete: false });
  const before = await task();
  await createLegacyManagedDeliveryReaper({ inspect })(pool);
  expect(await task()).toEqual(before);
  expect(await events('managed_delivery_rejected')).toHaveLength(1);
  expect(await events('legacy_managed_delivery_attempt')).toHaveLength(0);
  expect(inspect.mock.calls.some(([input]) => input.task_id === id)).toBe(false);
});

it.each(['阶段验收未完成', '缺少独立复验'])('旧候选%s时不预约，也不追加拒绝', async reason => {
  const { codingStageReceipt } = await import('../../routes/__tests__/helpers/coding-pathway-receipt.js');
  const { createLegacyManagedDeliveryReaper } = await import('../../lib/legacy-managed-delivery.js');
  const { codingPathwayCandidateVerification, hasCompleteCodingPathwayEvidence } = await import('../../lib/coding-pathway-completion.js');
  const { id, run, task, events, inspect } = await legacyDelivery();
  const result = codingStageReceipt(id);
  for (const record of Object.values(result)) record.actor = 'brain-tick-7';
  result.ship_candidate.current_run_id = run;
  const full = reason === '缺少独立复验';
  if (full) {
    const proof = result.coding_pathway_stage_verification;
    result.coding_pathway_selection.acceptance = proof.evidence.map(item => item.criterion);
    delete proof.stage;
    delete proof.pending_criteria;
    proof.verdict = 'pass';
    result.coding_pathway_verification = proof;
    delete result.coding_pathway_stage_verification;
  }
  const { rows: [before] } = await pool.query('UPDATE tasks SET result=$2 WHERE id=$1 RETURNING *', [id, result]);
  expect(codingPathwayCandidateVerification(before)).toBeTruthy();
  expect(hasCompleteCodingPathwayEvidence(before)).toBe(full);
  await createLegacyManagedDeliveryReaper({ inspect })(pool);
  expect(await task()).toEqual({ status: before.status, result: before.result });
  expect(await events('managed_delivery_rejected')).toHaveLength(1);
  expect(await events('legacy_managed_delivery_attempt')).toHaveLength(0);
  expect(inspect.mock.calls.some(([input]) => input.task_id === id)).toBe(false);
});

managedDeliveryCases(() => pool, legacyDelivery);

managedExitNewCases({ database: () => pool, identity, launch });
