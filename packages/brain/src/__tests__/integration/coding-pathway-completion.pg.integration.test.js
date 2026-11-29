import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codingPathwayCompletionError } from '../../lib/coding-pathway-completion.js';
import { buildTerminalUpdate } from '../../lib/task-terminal.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

let db;

beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
    throw new Error('Poteto 结单验证只允许 scratch 或 CI 隔离数据库');
  }
  db = new pg.Client({
    database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
    port: Number(process.env.DB_PORT || 5432), password: process.env.DB_PASSWORD || '',
  });
  await db.connect();
  expect((await db.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  await db.query('BEGIN');
  await db.query(`CREATE TEMP TABLE tasks (id uuid PRIMARY KEY, task_type text, status text,
    updated_at timestamptz, completed_at timestamptz, claimed_by text, claimed_at timestamptz, payload jsonb, result jsonb)`);
  await db.query(`CREATE TEMP TABLE task_runs
    (task_id uuid, run_id uuid, status text, result jsonb, context jsonb, ended_at timestamptz)`);
});

afterAll(async () => {
  if (!db) return;
  try { await db.query('ROLLBACK'); } finally { await db.end(); }
});

const receiptForAnotherTask = () => codingReceipt(randomUUID());
function wrongRevision(id) {
  const receipt = codingReceipt(id);
  receipt.coding_pathway_verification.source_revision = 'c'.repeat(40);
  return receipt;
}
function wrongEvidenceType(id) {
  const receipt = codingReceipt(id);
  receipt.coding_pathway_verification.evidence = { sha256: 'b'.repeat(64) };
  return receipt;
}
const cases = [
  ['无凭证', 'dev', {}, () => ({}), false],
  ['同单同版本', 'dev', {}, codingReceipt, true],
  ['同单自动派发', 'codex_dev', {}, codingReceipt, true],
  ['其他任务凭证', 'codex_dev', {}, receiptForAnotherTask, false],
  ['错版', 'dev', {}, wrongRevision, false],
  ['错误证据类型', 'dev', {}, wrongEvidenceType, false],
  ['改写任务类型但保留编码语义', 'research', { work_kind: 'coding_mutation' }, () => ({}), false],
  ['非开发任务', 'research', {}, () => ({}), true],
];

describe.each(['completed', 'completed_no_pr'])('真实 PostgreSQL 原子结单 %s', status => {
  it.each(cases)('%s', async (_label, task_type, payload, receipt, allowed) => {
    const id = randomUUID();
    const result = receipt(id);
    expect(codingPathwayCompletionError({ id, task_type, payload, result }) === null).toBe(allowed);
    await db.query('INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,$2,$3,$4,$5)',
      [id, task_type, 'in_progress', payload, result]);
    const { sql, params } = buildTerminalUpdate(id, status, { onlyIfStatus: 'in_progress' });
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    const stored = await db.query('SELECT status FROM tasks WHERE id=$1', [id]);
    expect(stored.rows[0].status).toBe(allowed ? status : 'in_progress');
  });
});

it('允许既有终态回填合并事实，无凭证开发任务仍不可晋升至新的终态', async () => {
  const id = randomUUID();
  await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'dev','completed','{}','{}')", [id]);
  const { sql, params } = buildTerminalUpdate(id, 'completed', { onlyIfStatus: 'completed' });
  expect((await db.query(sql, params)).rowCount).toBe(1);
  const promote = buildTerminalUpdate(id, 'completed_no_pr', { onlyIfStatus: 'completed' });
  expect((await db.query(promote.sql, promote.params)).rowCount).toBe(0);
});

it('自动回调只在原 PR 的真实合并 HEAD 到达后结单', async () => {
  const id = randomUUID();
  const result = codingReceipt(id);
  const prUrl = 'https://github.com/org/repo/pull/1';
  const headSha = 'a'.repeat(40);
  Object.assign(result.coding_pathway_verification, { pr_url: prUrl, head_sha: headSha });
  expect(codingPathwayCompletionError({ id, task_type: 'codex_dev', result }, 'completed_no_pr')?.code)
    .toBe('CODING_PATHWAY_COMPLETION_STATUS_REQUIRED');
  await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'codex_dev','in_progress','{}',$2)", [id, result]);
  for (const [codingMergeProof, rowCount] of [
    [undefined, 0], [{ prUrl, headSha: 'b'.repeat(40) }, 0], [{ prUrl, headSha }, 1],
  ]) {
    const { sql, params } = buildTerminalUpdate(id, 'completed', { onlyIfStatus: 'in_progress', codingMergeProof });
    expect((await db.query(sql, params)).rowCount).toBe(rowCount);
  }
});
