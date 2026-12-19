import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  codingPathwayCandidateVerification, codingPathwayCompletionError, codingPathwayMutationError,
  codingPathwayReadbackTerminalStatus, readCodingSelection,
} from '../../lib/coding-pathway-completion.js';
import { buildTerminalUpdate } from '../../lib/task-terminal.js';
import { codingReceipt, codingStageReceipt, withLegacySelectionFields } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { legacyTask } from '../../routes/__tests__/helpers/legacy-executor-task.js';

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

describe('历史冻结字段的 JS 与 PostgreSQL 同一判定', () => {
  it.each([
    ['现代', () => {}, true],
    ['现代混用相同历史身份', result => {
      const frozen = result.coding_pathway_selection;
      frozen.original_executor = frozen.actor;
    }, false],
    ['现代混用冲突历史身份', result => {
      result.coding_pathway_selection.original_executor = 'wrong:owner';
    }, false],
    ['历史', result => withLegacySelectionFields(result), true],
    ['匹配双套', result => withLegacySelectionFields(result, true), true],
    ['部分双套', result => { result.coding_pathway_selection.play = 'bug-fix'; }, false],
    ['混用字段', result => {
      withLegacySelectionFields(result);
      result.coding_pathway_selection.source_revision = result.coding_pathway_selection.upstream_sha;
      delete result.coding_pathway_selection.upstream_sha;
    }, false],
    ['冲突 PLAY', result => { withLegacySelectionFields(result, true).coding_pathway_selection.play = 'feature'; }, false],
    ['冲突版本', result => { withLegacySelectionFields(result, true).coding_pathway_selection.upstream_sha = '0'.repeat(40); }, false],
    ['冲突 DoD', result => { withLegacySelectionFields(result, true).coding_pathway_selection.dod.reverse(); }, false],
    ['无效 DoD', result => { withLegacySelectionFields(result).coding_pathway_selection.dod[0] = null; }, false],
    ['重复 DoD', result => { withLegacySelectionFields(result).coding_pathway_selection.dod.push('原用例通过'); }, false],
    ['变更 DoD', result => { withLegacySelectionFields(result).coding_pathway_selection.dod[0] = '变化的验收'; }, false],
    ['错误候选执行者', result => { withLegacySelectionFields(result).ship_candidate.actor = 'other:owner'; }, false],
    ['错误原单认领者', (result, task) => { withLegacySelectionFields(result); task.claimed_by = 'other:owner'; }, false],
  ])('%s 保持冻结记录', async (_label, change, allowed) => {
    const id = randomUUID();
    const result = codingStageReceipt(id);
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    proof.verdict = 'pass';
    proof.evidence = result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion }));
    result.coding_pathway_verification = proof;
    const task = { id, task_type: 'dev', status: 'in_progress', claimed_by: proof.actor, result };
    change(result, task);
    const frozen = structuredClone(result.coding_pathway_selection);
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",
      [id, task.claimed_by, result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', {
      onlyIfStatus: 'in_progress', codingMergeProof: { prUrl: proof.pr_url, headSha: proof.head_sha },
    });
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    expect(codingPathwayCompletionError(task, 'completed') === null).toBe(allowed);
    expect(result.coding_pathway_selection).toEqual(frozen);
    const { rows } = await db.query("SELECT status, result->'coding_pathway_selection' AS selection FROM tasks WHERE id=$1", [id]);
    expect(rows).toEqual([{ status: allowed ? 'completed' : 'in_progress', selection: frozen }]);
  });
});

function historicalFeatureTask(id) {
  const result = codingStageReceipt(id);
  const selection = result.coding_pathway_selection;
  Object.assign(selection, {
    playbook: 'feature',
    play: 'feature',
    upstream_sha: 'c'.repeat(40),
    DoD: [...selection.acceptance],
    executor: { actor: selection.actor },
  });
  const stageProof = result.coding_pathway_stage_verification;
  stageProof.playbook = selection.playbook;
  const { stage, pending_criteria, ...proof } = stageProof;
  proof.verdict = 'pass';
  proof.evidence = selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion }));
  result.coding_pathway_verification = proof;
  return { id, task_type: 'dev', status: 'in_progress', claimed_by: proof.actor, result };
}

describe('历史 Feature 记录的 JS 与 PostgreSQL 同一判定', () => {
  it.each([
    ['有效的历史 Feature', () => {}, true],
    ['顶层执行者冲突', ({ selection }) => { selection.actor = 'wrong:actor'; }, false],
    ['缺少顶层执行者', ({ selection }) => { delete selection.actor; }, false],
    ['认领者冲突', ({ task }) => { task.claimed_by = 'wrong:actor'; }, false],
    ['无认领者', ({ task }) => { task.claimed_by = null; }, false],
    ['凭证执行者冲突', ({ proof }) => { proof.actor = 'wrong:actor'; }, false],
    ['候选执行者冲突', ({ candidate }) => { candidate.actor = 'wrong:actor'; }, false],
    ['其他任务的候选', ({ candidate }) => { candidate.task_id = randomUUID(); }, false],
    ['其他任务的凭证', ({ proof }) => { proof.task_id = randomUUID(); }, false],
    ['候选 HEAD 不符', ({ candidate }) => { candidate.head_sha = 'd'.repeat(40); }, false],
    ['候选 PR 不符', ({ candidate }) => { candidate.pr_url += '0'; }, false],
    ['开发基线格式无效', ({ selection }) => { selection.upstream_sha = 'invalid'; }, false],
    ['开发基线须为字符串', ({ selection }) => { selection.upstream_sha = 1e39; }, false],
    ['缺少开发基线', ({ selection }) => { delete selection.upstream_sha; }, false],
    ['缺少历史 PLAY', ({ selection }) => { delete selection.play; }, false],
    ['pstack 版本格式无效', ({ selection, proof }) => {
      selection.source_revision = proof.source_revision = 'invalid';
    }, false],
    ['凭证误用开发基线', ({ selection, proof }) => { proof.source_revision = selection.upstream_sha; }, false],
    ['PLAY 冲突', ({ selection }) => { selection.play = 'bug-fix'; }, false],
    ['混用小写 dod', ({ selection }) => { selection.dod = [...selection.acceptance]; }, false],
    ['DoD 篡改', ({ selection }) => { selection.DoD[0] = '不同的验收'; }, false],
    ['缺少 DoD', ({ selection }) => { delete selection.DoD; }, false],
    ['缺少 executor', ({ selection }) => { delete selection.executor; }, false],
    ['重复验收项', ({ selection, proof }) => {
      selection.acceptance.push(selection.acceptance[0]);
      selection.DoD.push(selection.DoD[0]);
      proof.evidence.push(proof.evidence[0]);
    }, false],
    ['完整凭证没有证据', ({ proof }) => { proof.evidence = []; }, false],
    ['证据摘要与候选不符', ({ proof }) => { proof.evidence[0].sha256 = 'd'.repeat(64); }, false],
  ])('%s', async (_label, change, allowed) => {
    const id = randomUUID();
    const task = historicalFeatureTask(id);
    const {
      coding_pathway_selection: selection, ship_candidate: candidate, coding_pathway_verification: proof,
    } = task.result;
    const codingMergeProof = { prUrl: candidate.pr_url, headSha: candidate.head_sha };
    change({ task, selection, candidate, proof });
    const frozen = structuredClone(selection);

    expect.soft(codingPathwayCompletionError(task, 'completed') === null).toBe(allowed);
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",
      [id, task.claimed_by, task.result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', { onlyIfStatus: 'in_progress', codingMergeProof });
    expect.soft((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    const { rows: [stored] } = await db.query('SELECT id, status, claimed_by, result FROM tasks WHERE id=$1', [id]);
    expect.soft(stored.status).toBe(allowed ? 'completed' : 'in_progress');
    expect(stored.result.coding_pathway_selection).toEqual(frozen);
    expect(codingPathwayReadbackTerminalStatus(stored, id)).toBe(allowed ? 'completed' : null);
    expect(selection).toEqual(frozen);
  });

  it('只读使用历史候选及终态，拒绝新登记或改写', () => {
    const task = historicalFeatureTask(randomUUID());
    const selection = task.result.coding_pathway_selection;
    delete task.result.coding_pathway_verification;
    expect.soft(codingPathwayCandidateVerification(task)).toEqual(task.result.coding_pathway_stage_verification);

    expect(readCodingSelection(selection, { allowLegacy: false })).toBeNull();
    expect(codingPathwayMutationError({ ...task, result: {} }, { coding_pathway_selection: selection })?.code)
      .toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    const changed = { ...selection, upstream_sha: 'd'.repeat(40) };
    expect(codingPathwayMutationError(task, { coding_pathway_selection: changed })?.code)
      .toBe('CODING_PATHWAY_SELECTION_IMMUTABLE');
  });
});

function historicalOriginalExecutorTask(id) {
  const task = historicalFeatureTask(id);
  const selection = task.result.coding_pathway_selection;
  const { actor } = selection;
  delete selection.actor;
  delete selection.executor;
  delete selection.DoD;
  selection.original_executor = actor;
  selection.playbook_sha256 = 'e'.repeat(64);
  return task;
}

describe('original_executor 冻结身份在 JS 和 PostgreSQL 的读取', () => {
  it.each([
    ['同一个认领者', () => {}, true],
    ['缺少历史执行者', ({ selection }) => { delete selection.original_executor; }, false],
    ['空白历史执行者', ({ selection, task }) => {
      selection.original_executor = task.claimed_by = '\uFEFF \t';
    }, false],
    ['缺少认领者', ({ task }) => { task.claimed_by = null; }, false],
    ['错误认领者', ({ task }) => { task.claimed_by = 'wrong:claim'; }, false],
    ['混用相同顶层身份', ({ selection }) => { selection.actor = selection.original_executor; }, false],
    ['混用冲突嵌套身份', ({ selection }) => { selection.executor = { actor: 'wrong:owner' }; }, false],
    ['混用空身份字段', ({ selection }) => { selection.executor = null; }, false],
    ['混用大写 DoD', ({ selection }) => { selection.DoD = [...selection.acceptance]; }, false],
    ['混用旧版 DoD', ({ selection }) => { selection.dod = [...selection.acceptance]; }, false],
    ['验收被改动', ({ selection }) => { selection.acceptance[0] = '其他验收'; }, false],
    ['缺少历史 PLAY', ({ selection }) => { delete selection.play; }, false],
    ['冲突历史 PLAY', ({ selection }) => { selection.play = 'bug-fix'; }, false],
    ['缺少独立开发基线', ({ selection }) => { delete selection.upstream_sha; }, false],
    ['独立开发基线格式无效', ({ selection }) => { selection.upstream_sha = 'bad'; }, false],
    ['缺少固定 PLAY 摘要', ({ selection }) => { delete selection.playbook_sha256; }, false],
    ['固定 PLAY 摘要无效', ({ selection }) => { selection.playbook_sha256 = 1e63; }, false],
    ['固定来源版本无效', ({ selection, proof }) => { selection.source_revision = proof.source_revision = 'bad'; }, false],
    ['凭证误用开发基线', ({ selection, proof }) => { proof.source_revision = selection.upstream_sha; }, false],
    ['凭证执行者冲突', ({ proof }) => { proof.actor = 'wrong:proof'; }, false],
    ['候选执行者冲突', ({ candidate }) => { candidate.actor = 'wrong:candidate'; }, false],
  ])('%s', async (_label, change, allowed) => {
    const task = historicalOriginalExecutorTask(randomUUID());
    const { id, result } = task;
    const {
      coding_pathway_selection: selection, ship_candidate: candidate, coding_pathway_verification: proof,
    } = result;
    change({ task, selection, candidate, proof });
    const frozen = structuredClone(selection);
    const codingMergeProof = { prUrl: candidate.pr_url, headSha: candidate.head_sha };

    expect.soft(codingPathwayCompletionError(task, 'completed') === null).toBe(allowed);
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",
      [id, task.claimed_by, task.result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', { onlyIfStatus: 'in_progress', codingMergeProof });
    expect.soft((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    const { rows: [stored] } = await db.query('SELECT id, status, claimed_by, result FROM tasks WHERE id=$1', [id]);
    expect.soft(stored.status).toBe(allowed ? 'completed' : 'in_progress');
    expect.soft(codingPathwayReadbackTerminalStatus(stored, id)).toBe(allowed ? 'completed' : null);
    expect(stored.result.coding_pathway_selection).toEqual(frozen);
    expect(selection).toEqual(frozen);
    if (allowed) {
      expect(stored.claimed_by).toBeNull();
      stored.result.coding_pathway_verification.actor = 'wrong:proof';
      expect(codingPathwayReadbackTerminalStatus(stored, id)).toBeNull();
    }
  });

  it.each(['completed', 'completed_no_pr'])('无 PR 的合法完整验收释放 claim 后读回 %s', async status => {
    const task = historicalOriginalExecutorTask(randomUUID());
    const { id, result } = task;
    const proof = result.coding_pathway_verification;
    delete result.ship_candidate;
    delete result.coding_pathway_stage_verification;
    delete proof.pr_url;
    delete proof.head_sha;
    expect(codingPathwayCompletionError(task, status)).toBeNull();
    expect(codingPathwayCompletionError({ ...task, claimed_by: null }, status)).not.toBeNull();

    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",
      [id, task.claimed_by, result]);
    const { sql, params } = buildTerminalUpdate(id, status, { onlyIfStatus: 'in_progress' });
    expect((await db.query(sql, params)).rowCount).toBe(1);
    const { rows: [stored] } = await db.query('SELECT id, status, claimed_by, result FROM tasks WHERE id=$1', [id]);
    expect(stored.claimed_by).toBeNull();
    expect.soft(codingPathwayReadbackTerminalStatus(stored, id)).toBe(status);
    expect(codingPathwayReadbackTerminalStatus({ ...stored, status: 'failed' }, id)).toBeNull();
    expect(codingPathwayReadbackTerminalStatus({ ...stored, claimed_by: 'wrong:owner' }, id)).toBeNull();
    stored.result.coding_pathway_verification.actor = 'wrong:owner';
    expect(codingPathwayReadbackTerminalStatus(stored, id)).toBeNull();
  });

  it('禁止以历史身份或混入历史字段登记现代选择', () => {
    const task = historicalOriginalExecutorTask(randomUUID());
    const selection = task.result.coding_pathway_selection;
    expect(codingPathwayMutationError({ ...task, result: {} }, { coding_pathway_selection: selection })?.code)
      .toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    const { play, upstream_sha, playbook_sha256, ...modern } = selection;
    modern.actor = task.claimed_by;
    modern.source_revision = investigationRevision;
    for (const original_executor of [task.claimed_by, 'wrong:owner']) {
      expect.soft(codingPathwayMutationError({ ...task, result: {} }, {
        coding_pathway_selection: { ...modern, original_executor },
      })?.code).toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    }
    delete modern.original_executor;
    expect(codingPathwayMutationError({ ...task, result: {} }, { coding_pathway_selection: modern })).toBeNull();
    const changed = { ...selection, original_executor: 'wrong:owner' };
    expect(codingPathwayMutationError(task, { coding_pathway_selection: changed })?.code)
      .toBe('CODING_PATHWAY_SELECTION_IMMUTABLE');
  });

  it('沿用跨 PR 更换阶段要求，完整验收须与新候选同 PR 同 HEAD', () => {
    const task = historicalOriginalExecutorTask(randomUUID());
    const { result } = task;
    const { ship_candidate: candidate, coding_pathway_stage_verification: stage, coding_pathway_verification: full } = result;
    const pr_url = 'https://github.com/perfectuser21/cecelia/pull/42';
    const head_sha = 'd'.repeat(40);
    const next = {
      ship_candidate: { ...candidate, pr_number: 42, pr_url, head_sha },
      coding_pathway_stage_verification: { ...stage, pr_url, head_sha },
    };
    delete result.coding_pathway_stage_verification;
    const before = structuredClone(result);

    expect(codingPathwayMutationError(task, next)?.code).toBe('CODING_PATHWAY_VERIFICATION_INVALID');
    next.coding_pathway_verification = { ...full, pr_url, head_sha };
    expect(codingPathwayMutationError(task, next)).toBeNull();
    expect(result).toEqual(before);
    const updated = { ...task, result: { ...result, ...next } };
    expect(codingPathwayCandidateVerification(updated)).toEqual(next.coding_pathway_verification);
  });
});

describe.each([['现代', false], ['历史', true]])('%s选项的 JS 和 PostgreSQL 空白字符判断', (_schema, legacy) => {
  it.each([
    ['DoD BOM', 'criterion', '\uFEFF', false],
    ['DoD 不换行空格', 'criterion', '\u00A0', false],
    ['混合空白 DoD', 'criterion', '\uFEFF\t\u00A0\u3000\u2028\u2029', false],
    ['空白意图', 'intent', '\uFEFF', false],
    ['空白执行者', 'actor', '\u00A0', false],
    ['空白证据', 'ref', '\uFEFF', false],
    ['中文 DoD', 'criterion', '真实验收', true],
    ['空白包围的中文 DoD', 'criterion', '\uFEFF\u00A0真实验收\u3000\uFEFF', true],
    ['非 ES 空白 U+0085', 'criterion', '\u0085', true],
  ])('%s', async (_label, field, value, allowed) => {
    const id = randomUUID();
    const result = codingReceipt(id);
    const selection = result.coding_pathway_selection;
    const evidence = result.coding_pathway_verification.evidence[0];
    if (field === 'criterion') {
      selection.acceptance = [value];
      evidence.criterion = value;
    } else if (field === 'ref') {
      evidence.ref = value;
    } else {
      selection[field] = value;
    }
    if (legacy) withLegacySelectionFields(result);
    const task = { id, task_type: 'dev', status: 'in_progress', claimed_by: selection.actor, result };
    expect(codingPathwayCompletionError(task, 'completed') === null).toBe(allowed);
    await db.query("INSERT INTO tasks(id,task_type,status,claimed_by,payload,result) VALUES($1,'dev','in_progress',$2,'{}',$3)",
      [id, task.claimed_by, result]);
    const { sql, params } = buildTerminalUpdate(id, 'completed', { onlyIfStatus: 'in_progress' });
    expect((await db.query(sql, params)).rowCount).toBe(allowed ? 1 : 0);
    const { rows } = await db.query('SELECT status FROM tasks WHERE id=$1', [id]);
    expect(rows).toEqual([{ status: allowed ? 'completed' : 'in_progress' }]);
  });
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

it.each(['valid','top-conflict','top-empty','claim','candidate','receipt','missing-claim','changed-dod','changed-title','missing-full'])(
  '真实冻结executor.actor在SQL与JS均核对%s', async mode => {
    const task=legacyTask(mode!=='missing-full');
    const id=randomUUID();task.id=id;
    for(const key of ['ship_candidate','coding_pathway_stage_verification','coding_pathway_verification'])if(task.result[key])task.result[key].task_id=id;
    const r=task.result;
    if(mode==='top-conflict')r.coding_pathway_selection.actor='wrong';
    if(mode==='top-empty')r.coding_pathway_selection.actor='';
    if(mode==='missing-claim')task.claimed_by=null;
    if(mode==='changed-dod')r.coding_pathway_selection.acceptance.pop();
    if(mode==='changed-title')r.coding_pathway_selection.play='Feature';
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
