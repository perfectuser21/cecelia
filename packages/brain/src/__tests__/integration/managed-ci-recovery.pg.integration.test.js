import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { recoverManagedCiRun } from '../../lib/managed-ci-recovery.js';

const schema = `ci_recovery_${randomUUID().replaceAll('-', '')}`;
const id = randomUUID();
const oldRun = randomUUID();
const repo = 'perfectuser21/cecelia';
const branch = 'cp-live-race';
const head = 'a'.repeat(40);
const actor = 'original-owner';
const pr = 41;
const url = `https://github.com/${repo}/pull/${pr}`;
const path = '/receipt/fixture.json';
const hash = 'c'.repeat(64);
const source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const selection = { actor, playbook: 'bug-fix', source_revision, intent: 'restore same PR', acceptance: ['fixture'] };
const candidate = { stage: 'candidate', task_id: id, actor, repo, pr_number: pr, head_sha: head, pr_url: url,
  pr_state: 'OPEN', merged: false, evidence: [{ path, sha256: hash }] };
const proof = { stage: 'candidate', verdict: 'recorded', task_id: id, actor, playbook: 'bug-fix', source_revision,
  head_sha: head, pr_url: url, pending_criteria: [], evidence: [{ criterion: 'fixture', ref: path, sha256: hash }] };
const worker = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id: id, run_id: oldRun,
  account_id: 'team1', machine_id: 'us-mac-m4', repo, branch };
let pool;
let admin;

beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
    throw Error('managed CI recovery requires scratch or CI test PostgreSQL');
  }
  const config = { database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432), password: process.env.DB_PASSWORD || '' };
  admin = new pg.Client(config);
  await admin.connect();
  expect((await admin.query('SELECT current_database() AS database')).rows[0].database).toBe(database);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...config, options: `-c search_path=${schema}` });
  await pool.query(`CREATE TABLE tasks (
    id uuid PRIMARY KEY, task_type text, status text, executor_kind text, claimed_by text, claimed_at timestamptz,
    payload jsonb, result jsonb, updated_at timestamptz
  ); CREATE TABLE task_runs (
    id uuid DEFAULT gen_random_uuid(), task_id uuid, run_id text UNIQUE, status text, context jsonb, workflow_id uuid
  ); CREATE TABLE workflows(id uuid PRIMARY KEY)`);
});

afterAll(async () => {
  if (pool) {
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  }
  if (admin) await admin.end();
});

it('preserves the exact claim timestamp and commits exactly one recovery under concurrent delivery', async () => {
  await pool.query(`INSERT INTO tasks VALUES($1,'codex_dev','in_progress','external-worker',$2,
    TIMESTAMPTZ '2026-12-01 10:00:00.123456+00',$3,$4,NOW())`,
  [id, actor, { repo: 'cecelia', branch, current_run_id: oldRun },
    { coding_pathway_selection: selection, ship_candidate: candidate, coding_pathway_stage_verification: proof }]);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,$2,'running',$3)`,
    [id, oldRun, { coding_launch: worker }]);
  const observed = { repo, pr, head, branch, run: 802, attempt: 1,
    run_url: `https://github.com/${repo}/actions/runs/802`, failed_jobs: [] };
  let inspected = 0;
  let releaseInspection;
  const allInspected = new Promise(resolve => { releaseInspection = resolve; });
  const deps = {
    inspect: async identity => {
      expect(identity.run_id).toBe(oldRun);
      if (++inspected === 2) releaseInspection();
      await allInspected;
      return { status: 'exited', exit_code: 1 };
    },
    launch: vi.fn(async input => {
      await input.confirmReservation();
      const stored = (await pool.query('SELECT payload FROM tasks WHERE id = $1', [id])).rows[0];
      expect(stored.payload.current_run_id).toBe(input.runId);
      return { ...worker, status: 'accepted', run_id: input.runId, account_id: input.accountId };
    }),
  };
  const [a, b] = await Promise.all([recoverManagedCiRun({ pool, observed }, deps), recoverManagedCiRun({ pool, observed }, deps)]);
  expect(deps.launch).toHaveBeenCalledTimes(1);
  expect(a.run_id).toBe(b.run_id);
  const row = (await pool.query('SELECT payload,claimed_by,result FROM tasks WHERE id=$1', [id])).rows[0];
  expect(row.claimed_by).toBe(actor);
  expect(row.result.coding_pathway_selection).toEqual(selection);
  expect(row.result.ship_candidate).toEqual(candidate);
  expect(row.result.managed_ci_recovery.status).toBe('launched');
  const runs = (await pool.query("SELECT run_id, context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1", [id])).rows;
  expect(runs.find(run => run.run_id === a.run_id)?.launch).toEqual({ ...worker, run_id: a.run_id });
  expect(runs.find(run => run.run_id === oldRun)?.launch).toEqual(worker);
  expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1', [id])).rows[0].n).toBe(2);
});
