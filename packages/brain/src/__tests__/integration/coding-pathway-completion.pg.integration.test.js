import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codingPathwayCompletionError } from '../../lib/coding-pathway-completion.js';
import { buildTerminalUpdate } from '../../lib/task-terminal.js';
import { codingReceipt, codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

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
function multipleCriteria(id, evidenceFor) {
  const receipt = codingReceipt(id);
  receipt.coding_pathway_selection.acceptance.push('合并后验收');
  const [first] = receipt.coding_pathway_verification.evidence;
  const second = { ...first, criterion: '合并后验收' };
  receipt.coding_pathway_verification.evidence = evidenceFor(first, second);
  return receipt;
}

const cases = [
  ['无凭证', 'dev', {}, () => ({}), false],
  ['同单同版本', 'dev', {}, codingReceipt, true],
  ['同单自动派发', 'codex_dev', {}, codingReceipt, true],
  ['候选阶段事实', 'dev', {}, codingStageReceipt, false],
  ['完整凭证缺项', 'dev', {}, id => multipleCriteria(id, first => [first]), false],
  ['完整凭证有重复项', 'dev', {}, id => multipleCriteria(id, first => [first, first]), false],
  ['完整凭证有未知项', 'dev', {}, id => multipleCriteria(id, (first, second) => [first, { ...second, criterion: '陌生验收' }]), false],
  ['完整凭证逆序', 'dev', {}, id => multipleCriteria(id, (first, second) => [second, first]), false],
  ['完整凭证全部覆盖', 'dev', {}, id => multipleCriteria(id, (first, second) => [first, second]), true],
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
    await db.query('INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,$2,$3,$4,$5)',
      [id, task_type, 'in_progress', payload, result]);
    const { sql, params } = buildTerminalUpdate(id, status, { onlyIfStatus: 'in_progress' });
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    const stored = await db.query('SELECT status FROM tasks WHERE id=$1', [id]);
    expect(stored.rows[0].status).toBe(allowed ? status : 'in_progress');
    expect(codingPathwayCompletionError({ id, task_type, payload, result }, status) === null).toBe(allowed);
  });
});

it.each(['新候选 HEAD', '其他执行者', '候选产物已更换', '当前完整候选'])(
  '带 PR 的完整验证必须匹配%s', async scenario => {
    const id = randomUUID();
    const result = codingStageReceipt(id);
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    proof.verdict = 'pass';
    proof.evidence = result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion }));
    result.coding_pathway_verification = proof;
    const candidate = result.ship_candidate;
    if (scenario === '新候选 HEAD') {
      candidate.head_sha = 'c'.repeat(40);
      result.coding_pathway_stage_verification.head_sha = candidate.head_sha;
    }
    if (scenario === '其他执行者') candidate.actor = 'other:actor';
    if (scenario === '候选产物已更换') candidate.evidence = [];
    const allowed = scenario === '当前完整候选';
    await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'codex_dev','in_progress','{}',$2)", [id, result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', {
      onlyIfStatus: 'in_progress', codingMergeProof: { prUrl: proof.pr_url, headSha: proof.head_sha },
    });
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    expect(codingPathwayCompletionError({ id, task_type: 'codex_dev', result }, 'completed') === null).toBe(allowed);
  }
);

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

import {legacyTask} from '../../routes/__tests__/helpers/legacy-executor-task.js';
it.each(['valid','top-conflict','top-empty','claim','candidate','receipt','missing-claim','changed-dod','missing-full'])(
  '真实冻结executor.actor在SQL与JS均核对%s', async mode => {
    const task=legacyTask(mode!=='missing-full');
    const id=randomUUID();task.id=id;
    for(const key of ['ship_candidate','coding_pathway_stage_verification','coding_pathway_verification'])if(task.result[key])task.result[key].task_id=id;
    const r=task.result;
    if(mode==='top-conflict')r.coding_pathway_selection.actor='wrong';
    if(mode==='top-empty')r.coding_pathway_selection.actor='';
    if(mode==='missing-claim')task.claimed_by=null;
    if(mode==='changed-dod')r.coding_pathway_selection.acceptance.pop();
    if(mode==='claim')task.claimed_by='wrong';
    if(mode==='candidate')r.ship_candidate.actor='wrong';
    if(mode==='receipt')r.coding_pathway_verification.actor='wrong';
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",[id,task.claimed_by,r]);
    const proof=r.ship_candidate;
    const {sql,params}=buildTerminalUpdate(id,'completed',{onlyIfStatus:'in_progress',codingMergeProof:{prUrl:proof.pr_url,headSha:proof.head_sha}});
    expect((await db.query(sql,params)).rowCount).toBe(mode==='valid'?1:0);
    expect(codingPathwayCompletionError(task,'completed')===null).toBe(mode==='valid');
  });


it('Toonflow 终态消费仅与原运行和签名完全匹配的独立验签记录', async () => {
  const id = randomUUID(), run = randomUUID();
  const repo = 'perfectuser21/zenithjoy-toonflow', base = 'd'.repeat(40);
  const payload = { repo: 'zenithjoy-toonflow', base_repo: repo, base_ref: 'refs/heads/master',
    base_sha: base, branch: 'cp-toonflow-verification', map_scope: ['toonflow_managed_coding'], current_run_id: run };
  const result = codingStageReceipt(id);
  const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
  const url = `https://github.com/${repo}/pull/41`;
  const head = result.ship_candidate.head_sha;
  Object.assign(result.ship_candidate, { repo, pr_url: url });
  result.coding_pathway_stage_verification.pr_url = url;
  result.coding_pathway_verification = { ...proof, pr_url: url, verdict: 'pass',
    evidence: result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion })) };
  result.independent_e2e = { body: 'fixture', signature: 'signed-by-worker' };
  const seal = { task_id: id, pr_url: url, repo, base, head, run_id: run, signature: result.independent_e2e.signature };
  await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'codex_dev','in_progress',$2,$3)", [id, payload, result]);
  const { sql, params } = buildTerminalUpdate(id, 'completed', {
    onlyIfStatus: 'in_progress', codingMergeProof: { prUrl: url, headSha: head },
  });
  expect((await db.query(sql, params)).rowCount).toBe(0);
  for (const patch of [{ head: 'c'.repeat(40) }, { run_id: randomUUID() }, { signature: 'changed' }, {}]) {
    result.toonflow_coding_qa_verified = { ...seal, ...patch };
    await db.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, result]);
    const allowed = Object.keys(patch).length === 0;
    expect(codingPathwayCompletionError({ id, task_type: 'codex_dev', payload, result }, 'completed') === null).toBe(allowed);
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
  }
});

it('通用终态 SQL 不能用合并凭证代替受保护阶段的生产核验', async () => {
  const id = randomUUID();
  const result = codingStageReceipt(id);
  const { stage, pending_criteria, ...candidateProof } = result.coding_pathway_stage_verification;
  const proof = { ...candidateProof, verdict: 'pass',
    evidence: result.coding_pathway_selection.acceptance.map(criterion => ({ ...candidateProof.evidence[0], criterion })) };
  result.coding_pathway_verification = proof;
  result.qa_stage_seal = { task_id: id, head: proof.head_sha, pr_url: proof.pr_url };
  await db.query("INSERT INTO tasks (id, task_type, status, payload, result) VALUES ($1,'dev','in_progress','{}',$2)", [id, result]);
  const { sql, params } = buildTerminalUpdate(id, 'completed', {
    codingMergeProof: { prUrl: proof.pr_url, headSha: proof.head_sha },
  });
  expect((await db.query(sql, params)).rowCount).toBe(0);
  expect((await db.query('SELECT status FROM tasks WHERE id=$1', [id])).rows[0].status).toBe('in_progress');
});
