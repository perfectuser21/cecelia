import { independentFixture } from './independent-proof-fixture.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { reconcileVerifiedMerge } from '../../lib/verified-merge-reconciliation.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

const HEAD = 'adf3a085d949ef50b4802aaefec3355bda7bcc28';
const MERGE = 'a6cf608d4af99354004835acb27c569c2cff8c15';
let db;

beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
    throw new Error('verified merge reconciliation only accepts scratch or CI test PostgreSQL');
  }
  db = new pg.Client({
    database,
    host: process.env.DB_HOST || '/tmp',
    user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432),
    password: process.env.DB_PASSWORD || '',
  });
  await db.connect();
  await db.query(`CREATE TEMP TABLE tasks (
    id uuid PRIMARY KEY, task_type text, description text, status text, updated_at timestamptz, completed_at timestamptz,
    claimed_by text, claimed_at timestamptz, payload jsonb, result jsonb, pr_url text,
    pr_status text, pr_merged_at timestamptz
  )`);
  await db.query(`CREATE TEMP TABLE task_runs (
    task_id uuid, run_id uuid, status text, result jsonb, context jsonb, ended_at timestamptz
  )`);
  await db.query(`CREATE TEMP TABLE task_events (
    task_id uuid, event_type text, payload jsonb, created_at timestamptz
  )`);
});

afterAll(async () => { if (db) await db.end(); });

it('atomically completes once and replays without duplicating the audit event', async () => {
  const id = randomUUID();
  const result = codingReceipt(id);
  Object.assign(result.coding_pathway_verification, {
    pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106',
    head_sha: HEAD,
  });
  const payload = {
    base_repo: 'perfectuser21/cecelia',
    base_sha: 'c5a5beb0de228f8bb7cc37c836acd7300a066a02',
    error_details: { type: 'orphan_detected', reason: 'process_disappeared' },
  };
  const proof = result.coding_pathway_verification;
  proof.actor = result.coding_pathway_selection.actor;
  result.ship_candidate = { task_id: id, stage: 'candidate', actor: proof.actor, repo: payload.base_repo,
    pr_number: 7106, pr_url: proof.pr_url, head_sha: HEAD,
    evidence: proof.evidence.map(item => ({path: item.ref, sha256: item.sha256})) };
  result.independent_e2e = independentFixture(payload, result);
  await db.query(
    "INSERT INTO tasks(id,task_type,status,payload,result) VALUES($1,'codex_dev','failed',$2,$3)",
    [id, payload, result],
  );
  const pool = {
    query: (...args) => db.query(...args),
    connect: async () => ({ query: (...args) => db.query(...args), release() {} }),
  };
  const deps = {
    pool,
    taskId: id,
    verifyDelivery: async () => true,
    readPr: async () => ({
      url: 'https://github.com/perfectuser21/cecelia/pull/7106', state: 'MERGED', headRefOid: HEAD,
      mergedAt: '2026-12-01T10:40:49Z', mergeCommit: { oid: MERGE },
    }),
    terminalHook: vi.fn(),
  };
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({ status: 'completed', replay: false });
  await expect(reconcileVerifiedMerge(deps)).resolves.toMatchObject({ status: 'completed', replay: true });
  const stored = (await db.query('SELECT status,pr_status,pr_merged_at,result FROM tasks WHERE id=$1', [id])).rows[0];
  expect(stored).toMatchObject({ status: 'completed', pr_status: 'merged' });
  expect(stored.pr_merged_at.toISOString()).toBe('2026-12-01T10:40:49.000Z');
  expect(stored.result.coding_pathway_selection).toEqual(result.coding_pathway_selection);
  expect(stored.result.coding_pathway_verification).toEqual(result.coding_pathway_verification);
  expect((await db.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='verified_merge_reconciled'", [id])).rows[0].n).toBe(1);
});
