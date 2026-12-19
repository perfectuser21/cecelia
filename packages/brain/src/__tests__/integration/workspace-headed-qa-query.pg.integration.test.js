import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import { directory } from '../../execution-directory/directory.js';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { createRegisteredCodingQaJob } from '../../lib/registered-coding-qa.js';

const schema = `workspace_qa_${randomUUID().replaceAll('-', '')}`;
let admin, pool;
beforeAll(async () => {
  if (process.env.DB_NAME && process.env.DB_NAME !== 'cecelia_scratch') throw Error('仅限 cecelia_scratch');
  const config = { database: 'cecelia_scratch', host: process.env.DB_HOST || '/tmp',
    user: process.env.DB_USER || process.env.USER, port: Number(process.env.DB_PORT || 5432),
    password: process.env.DB_PASSWORD || '' };
  admin = new pg.Client(config);
  await admin.connect();
  expect((await admin.query('SELECT current_database() AS name')).rows[0].name).toBe('cecelia_scratch');
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...config, options: `-c search_path=${schema}` });
  await pool.query(`CREATE TABLE tasks (id uuid PRIMARY KEY, parent_task_id uuid, task_type text, status text,
    claimed_by text, executor_kind text, title text, description text, payload jsonb, result jsonb,
    updated_at timestamptz DEFAULT now(), completed_at timestamptz)`);
});
afterAll(async () => {
  await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await admin.end(); }
});

it('真实查询只选择同仓 Workspace 前台缺项并按绑定基线派发', async () => {
  const id = randomUUID(), runId = randomUUID(), repo = 'perfectuser21/zenithjoy-workspace';
  const base = 'a'.repeat(40), head = 'b'.repeat(40), pr = 41;
  const url = `https://github.com/${repo}/pull/${pr}`;
  const result = codingStageReceipt(id);
  Object.assign(result.ship_candidate, { repo, pr_url: url, head_sha: head });
  Object.assign(result.coding_pathway_stage_verification, { pr_url: url, head_sha: head });
  for (const proof of [result.coding_pathway_selection, result.coding_pathway_stage_verification]) {
    proof.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  }
  const criteria = author.criteriaDigest(result.coding_pathway_selection.acceptance);
  result.coding_pathway_qa_failure = { code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING', repo, pr, base, head,
    development_run_id: null, run_id: runId, exit_code: 78, criteria_sha256: criteria, retry: '1' };
  const payload = { repo: 'zenithjoy-workspace', work_kind: 'coding_mutation', headed_manual: 'true', mode: 'headed',
    branch: 'cp-workspace', base_sha: 'c'.repeat(40), routing_receipt_id: randomUUID() };
  const actor = result.ship_candidate.actor;
  await pool.query("INSERT INTO tasks(id,task_type,status,claimed_by,executor_kind,payload,result) VALUES($1,'dev','in_progress',$2,'headed-session',$3,$4)", [id, actor, payload, result]);
  const worker = { status: 'exited', exit_code: 78, signal: null, repo, run_id: runId,
    development_run_id: null, criteria_sha256: criteria };
  const verifyHeadedCandidate = vi.fn(async () => true);
  const dispatch = vi.fn(async () => worker);
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, verifyHeadedCandidate, dispatch, advanceAuthor });
  const snapshot = { version: 'test', expiresAt: Date.now() + 30000,
    nodes: [{ canonical_id: 'us-mac-m4', state: 'active', machine_status: 'active', grants: [] }] };
  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 1, unavailable: 0 });
    expect(advanceAuthor).toHaveBeenCalledOnce();
    expect(advanceAuthor.mock.calls[0][0].candidate).toMatchObject({ repo, pr, base, head, url });
    await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{repo}',to_jsonb('cecelia'::text)) WHERE id=$1", [id]);
    advanceAuthor.mockClear();
    await expect(job(pool)).resolves.toMatchObject({ started: 0 });
    expect(advanceAuthor).not.toHaveBeenCalled();
  });
});
