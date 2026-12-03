import express from 'express';
import { generateKeyPairSync, sign } from 'node:crypto';
import {legacyTask} from './helpers/legacy-executor-task.js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from '../task-mutation-rate-limit.js';
import { codingReceipt, codingStageReceipt } from './helpers/coding-pathway-receipt.js';

const repo = 'perfectuser21/cecelia', number = 41, head = 'a'.repeat(40);
const url = `https://github.com/${repo}/pull/${number}`, id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const token = 'coding-merge-gate-fixture-internal-token';
const path = '/candidate';
const match = { repo, pr: number, head };
const poteto = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const artifact = { path: '/fixture/output.json', sha256: 'b'.repeat(64) };
const base = 'd'.repeat(40);
const developmentRun = '7ef5a4a6-55b4-4fa2-bc8d-eec909e5bd50';
const qaRun = '339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24';

function accepted() {
  const result = codingReceipt(id);
  result.coding_pathway_selection.source_revision = poteto;
  const { actor, acceptance } = result.coding_pathway_selection;
  result.ship_candidate = { schema_version:1, task_id:id, stage:'candidate', actor, repo, pr_number:number,
    head_sha:head, pr_url:url, pr_state:'OPEN', merged:false, evidence:[artifact] };
  Object.assign(result.coding_pathway_verification, {
    actor, pr_url:url, head_sha:head, source_revision:poteto, evidence:[{criterion:acceptance[0],ref:artifact.path,sha256:artifact.sha256}],
  });
  return { id, status:'in_progress', task_type:'dev', payload:{}, result };
}

describe('合并前原单校验入口', () => {
  const pool = { query: vi.fn() };
  let app;
  beforeEach(() => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rows:[accepted()] });
    app = express();
    app.use(createCodingMergeGateRouter({ pool }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('认证通过才查原单，返回不含验收文件正文的精确通过回执', async () => {
    await request(app).get(path).query(match).expect(401);
    expect(pool.query).not.toHaveBeenCalled();
    const response = await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(200);
    expect(pool.query.mock.calls[0][1]).toEqual([url,repo,head]);
    expect(response.body).toEqual({
      verdict:'pass', task_id:id, repo, pr: number, head,
      playbook:'bug-fix', source_revision:poteto,
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('真实冻结executor.actor原schema经认证HTTP子集核验保留原两项待验', async () => {
    const row=legacyTask();
    Object.assign(row.result.ship_candidate,{schema_version:1,repo,pr_number:number,pr_state:'OPEN',merged:false});
    const before=structuredClone(row);
    pool.query.mockResolvedValue({rows:[row]});
    const response=await request(app).get(path).query(match).set('Authorization',`Bearer ${token}`).expect(200);
    expect(response.body.pending_criteria).toEqual(row.result.coding_pathway_selection.acceptance.slice(3));
    expect(row).toEqual(before);
  });

  function stagedCandidate() {
    const row = accepted();
    row.result = codingStageReceipt(id);
    row.result.coding_pathway_selection.source_revision = poteto;
    row.result.coding_pathway_stage_verification.source_revision = poteto;
    return row;
  }

  it('接受已核实的候选阶段子集，并精确回显待验收项', async () => {
    const row = stagedCandidate();
    pool.query.mockResolvedValue({ rows: [row] });
    const response = await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(200);
    expect(response.body).toEqual({
      verdict: 'pass', task_id: id, repo, pr: number, head, playbook: 'bug-fix', source_revision: poteto,
      stage: 'candidate', pending_criteria: ['合并后镜像验收', '合并后站点验收'],
    });
  });

  it('同候选保存完整凭证后，合并校验使用已更新的验收结果', async () => {
    const row = stagedCandidate();
    const result = row.result;
    const { stage, pending_criteria, ...proof } = result.coding_pathway_stage_verification;
    proof.verdict = 'pass';
    proof.evidence = result.coding_pathway_selection.acceptance.map(criterion => ({ ...proof.evidence[0], criterion }));
    result.coding_pathway_verification = proof;
    pool.query.mockResolvedValue({ rows: [row] });
    const response = await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(200);
    expect(response.body).toEqual({
      verdict: 'pass', task_id: id, repo, pr: number, head, playbook: 'bug-fix', source_revision: poteto,
    });
  });

  it.each([
    ['空凭证', proof => { proof.evidence = []; proof.pending_criteria.unshift('原用例通过'); }],
    ['未知验收项', proof => { proof.evidence[0].criterion = '伪造验收项'; }],
    ['重复验收项', proof => { proof.evidence.push(proof.evidence[0]); }],
    ['缺少待验收项', proof => { proof.pending_criteria.pop(); }],
    ['待验收项逆序', proof => { proof.pending_criteria.reverse(); }],
    ['相对路径', (proof, candidate) => { proof.evidence[0].ref = candidate.evidence[0].path = 'fixture/output.json'; }],
    ['散列与候选不一致', proof => { proof.evidence[0].sha256 = 'c'.repeat(64); }],
    ['其他执行者', proof => { proof.actor = 'another:actor'; }],
    ['其他提交', proof => { proof.head_sha = 'c'.repeat(40); }],
    ['其他来源版本', proof => { proof.source_revision = 'c'.repeat(40); }],
    ['伪造完整通过', proof => { proof.verdict = 'pass'; }],
  ])('阶段凭证异常时拒绝合并（%s）', async (_label, mutate) => {
    const row = stagedCandidate();
    mutate(row.result.coding_pathway_stage_verification, row.result.ship_candidate);
    pool.query.mockResolvedValue({ rows: [row] });
    const response = await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(409);
    expect(response.body.code).toBe('CODING_MERGE_CANDIDATE_UNVERIFIED');
  });

  it('要求阶段凭证与当前任务认领者匹配', async () => {
    const row = { ...stagedCandidate(), claimed_by: 'different:owner' };
    pool.query.mockResolvedValue({ rows: [row] });
    await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(409);
  });

  it.each(['missing', 'duplicate', 'old head', 'wrong criterion', 'other upstream', 'completed', 'research'])('拒绝无法用于当前 PR 的凭证（%s）', async reason => {
    const row = accepted();
    if (reason === 'old head') row.result.coding_pathway_verification.head_sha = 'c'.repeat(40);
    if (reason === 'wrong criterion') row.result.coding_pathway_verification.evidence[0].criterion = '篡改验收';
    if (reason === 'other upstream') {
      row.result.coding_pathway_selection.source_revision = 'd'.repeat(40);
      row.result.coding_pathway_verification.source_revision = 'd'.repeat(40);
    }
    if (reason === 'completed') row.status = 'completed';
    if (reason === 'research') row.task_type = 'research';
    pool.query.mockResolvedValue({ rows:reason==='missing'?[]:reason==='duplicate'?[row,accepted()]:[row] });
    const response = await request(app).get(path).query(match).set('Authorization', `Bearer ${token}`).expect(409);
    expect(response.body.verdict).toBe('blocked');
  });

  it('在认证和查库前限制同一来源的请求，失败认证也消耗额度', async () => {
    const first = await request(app).get(path).query(match).expect(401);
    expect(first.headers.ratelimit).toBeDefined();
    for (let used = 1; used < TASK_MUTATION_RATE_LIMIT_OPTIONS.limit; used++) {
      await request(app).get(path).query(match).expect(401);
    }
    await request(app).get(path).query(match).set('X-Internal-Token', token).expect(429);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('拒绝格式错误或未登记的仓库和提交', async () => {
    for (const invalid of [{ ...match, repo:'external/fixture' }, { ...match, head:'abc' }, { ...match, pr:0 }]) {
      await request(app).get(path).query(invalid).set('Authorization', `Bearer ${token}`).expect(400);
    }
    expect(pool.query).not.toHaveBeenCalled();
  });
});

it('失败接力只接受内部身份与 GitHub 核验过的运行', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const observed = { ...match, run: 17, attempt: 1, branch: 'cp-original' };
  const observeCiFailure = vi.fn(async () => observed);
  const recoverCi = vi.fn(async () => ({ ...observed, status: 'launched', run_id: developmentRun,
    privateWorkerState: 'excluded' }));
  const route = express();
  route.use(express.json());
  route.use(createCodingMergeGateRouter({ pool: {}, observeCiFailure, recoverCi, ensureRecoveryAllowed: () => {} }));
  try {
    await request(route).post('/recover-ci').send(observed).expect(401);
    expect(observeCiFailure).not.toHaveBeenCalled();
    const response = await request(route).post('/recover-ci').send(observed)
      .set('Authorization', `Bearer ${token}`).expect(202);
    expect(recoverCi).toHaveBeenCalledWith({ pool: {}, observed });
    expect(response.body).toEqual({ ...match, status: 'launched', run_id: developmentRun });
    observeCiFailure.mockRejectedValueOnce(Object.assign(Error('unverified'), { code: 'MANAGED_CI_FAILURE_UNVERIFIED' }));
    await request(route).post('/recover-ci').send(observed).set('Authorization', `Bearer ${token}`).expect(409);
    expect(recoverCi).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('已验签合并孤儿恢复入口', () => {
  it('只接受内部认证和显式 task id，并返回幂等恢复回执', async () => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    const reconcileMerge = vi.fn(async ({ taskId }) => ({
      status: 'completed', merge_sha: 'f'.repeat(40), replay: false, receipt: { task_id: taskId },
    }));
    const app = express();
    app.use(express.json());
    app.use(createCodingMergeGateRouter({ pool: {}, reconcileMerge }));
    await request(app).post('/reconcile').send({ task_id: id }).expect(401);
    const response = await request(app).post('/reconcile').set('Authorization', `Bearer ${token}`)
      .send({ task_id: id }).expect(200);
    expect(response.body).toMatchObject({ success: true, status: 'completed', replay: false });
    expect(reconcileMerge).toHaveBeenCalledWith(expect.objectContaining({ taskId: id }));
    vi.unstubAllEnvs();
  });
});

describe('独立合并验收入口', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const check = async (change = receipt => receipt, options = {}) => {
    const row = options.row ?? accepted();
    row.payload = { base_sha: base, ...(options.headed ? {} : { mode: 'headless', current_run_id: developmentRun }) };
    const selection = row.result.coding_pathway_selection;
    const receipt = change({
      schema_version: 'poteto-independent-e2e/v1', task_id: id, repo, pr: number, base, head,
      development_run_id: options.headed ? null : developmentRun, development_actor: selection.actor,
      qa_run_id: qaRun, qa_actor: 'codex:independent-qa', playbook: selection.playbook,
      source_revision: selection.source_revision, verdict: 'PASS',
      codex: {
        base: { thread_id: '375ca88b-7d28-4897-ac7d-0bb743f33167', events_sha256: '4'.repeat(64), verdict: 'FAIL' },
        head: { thread_id: '0d3a4f59-2921-4ac3-a7ff-4657c542589f', events_sha256: '5'.repeat(64), verdict: 'PASS' },
      },
      evidence: [{ criterion: selection.acceptance[0], input_sha256: '1'.repeat(64),
        base: { observation: '未实现', sha256: '2'.repeat(64) },
        head: { observation: '通过', sha256: '3'.repeat(64) } }],
    });
    if (receipt) {
      const body = Buffer.from(JSON.stringify(receipt));
      row.result.independent_e2e = { body: body.toString('base64url'),
        signature: sign(null, body, options.privateKey ?? privateKey).toString('base64url') };
    } else {
      row.result.ship_candidate.reviewer = { actor: 'codex:qa', verdict: 'PASS' };
    }
    const app = express();
    const query = options.query ?? (async () => ({ rows: [row] }));
    app.use(express.json());
    app.use(createCodingMergeGateRouter({ pool: { query: (...args) => query(row, ...args) }, independentPublicKey: publicKey }));
    if (options.write) {
      const { independent_e2e, ...existing } = row.result;
      row.result = existing;
      return request(app).post('/candidate/independent').query({ ...match, base })
        .set('Authorization', `Bearer ${token}`).send({ independent_e2e });
    }
    return request(app).get('/candidate/independent').query({ ...match, base: options.base ?? base }).set('Authorization', `Bearer ${token}`);
  };

  beforeEach(() => vi.stubEnv('CECELIA_INTERNAL_TOKEN', token));
  afterEach(() => vi.unstubAllEnvs());

  it('将同候选的复检标识传给启动与查询，验收失败仍记录在原任务', async () => {
    const row = accepted();
    const dispatchQa = vi.fn(async ({ action }) => ({
      run_id: qaRun, status: action === 'start' ? 'accepted' : 'exited', exit_code: 78,
    }));
    const query = vi.fn(async sql => ({ rows: sql.includes('UPDATE') ? [{ id }] : [row] }));
    const app = express();
    app.use(createCodingMergeGateRouter({ pool: { query }, dispatchQa }));
    const params = { ...match, base, retry: '46914344449' };
    const auth = `Bearer ${token}`;
    await request(app).post('/candidate/independent/start').query(params).set('Authorization', auth).expect(202);
    await request(app).get('/candidate/independent/inspect').query(params).set('Authorization', auth).expect(200);
    expect(dispatchQa.mock.calls.map(([call]) => [call.action, call.candidate.retry])).toEqual([
      ['start', params.retry], ['inspect', params.retry],
    ]);
    const update = query.mock.calls.find(([sql]) => sql.includes('UPDATE'));
    expect(update?.[1][1]).toMatchObject({
      code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING', head, base, run_id: qaRun, exit_code: 78,
    });
    expect(update?.[1][0]).toBe(id);
  });

  it('拒绝格式错误或用于凭证入口的复检标识', async () => {
    const pool = { query: vi.fn() };
    const app = express();
    app.use(createCodingMergeGateRouter({ pool }));
    const auth = `Bearer ${token}`;
    await request(app).post('/candidate/independent/start').query({ ...match, base, retry: 'bad' }).set('Authorization', auth).expect(400);
    await request(app).get('/candidate/independent').query({ ...match, base, retry: '123' }).set('Authorization', auth).expect(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('只接受绑定当前候选、原单和冻结 DoD 的独立运行证明', async () => {
    const response = await check();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ verdict: 'pass', independent: { qa_run_id: qaRun, verdict: 'PASS', base, head } });
  });

  it('接受附带说明的通过判决', async () => {
    const response = await check(receipt => ({ ...receipt, verdict: 'PASS+NOTES', notes: '未切换强制规则',
      codex: { ...receipt.codex, head: { ...receipt.codex.head, verdict: 'PASS+NOTES' } } }));
    expect(response.status).toBe(200);
    expect(response.body.independent.verdict).toBe('PASS+NOTES');
  });

  it('即使证据仍匹配原单，也拒绝已改变的 PR 基线', async () => {
    expect((await check(undefined, { base: 'e'.repeat(40) })).status).toBe(409);
  });

  it('接受有头开发当前基线的新签名，不要求虚构派发编号', async () => {
    const currentBase = 'e'.repeat(40);
    const response = await check(receipt => ({ ...receipt, base: currentBase }), { base: currentBase, headed: true });
    expect(response.status).toBe(200);
    expect(response.body.independent.base).toBe(currentBase);
  });

  it('只接受独立签发且候选明确登记的后置项', async () => {
    const row = accepted();
    row.result = codingStageReceipt(id);
    row.result.coding_pathway_selection.source_revision = poteto;
    row.result.coding_pathway_stage_verification.source_revision = poteto;
    const acceptance = row.result.coding_pathway_selection.acceptance;
    const response = await check(receipt => ({ ...receipt, evidence: [receipt.evidence[0],
      ...acceptance.slice(1).map(criterion => ({ criterion, pending: 'after_merge' }))] }), { row });
    expect(response.status).toBe(200);
    expect(response.body.independent.pending_criteria).toEqual(acceptance.slice(1));
    expect((await check(receipt => ({ ...receipt, evidence: acceptance.map(criterion => ({ criterion, pending: 'after_merge' })) }), { row })).status).toBe(409);
  });

  it('拒绝提交格式正确但用非信任密钥签发的证明', async () => {
    expect((await check(undefined, { privateKey: generateKeyPairSync('ed25519').privateKey })).status).toBe(409);
  });

  it.each([true, false])('写入时仅允许原候选未改变（%s）', async written => {
    const query = vi.fn(async (row, sql, args) => {
      if (!sql.includes('UPDATE')) return { rows: [row] };
      expect(args[0]).toBe(id);
      expect(args[1]).toEqual(row.payload);
      expect(args[2]).toEqual(row.result);
      return { rows: written ? [{ independent_e2e: args[3] }] : [] };
    });
    const response = await check(undefined, { write: true, query });
    expect(response.status).toBe(written ? 200 : 409);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('无独立签名不能写入原单', async () => {
    const query = vi.fn(async row => ({ rows: [row] }));
    expect((await check(() => null, { write: true, query })).status).toBe(409);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['无凭证', () => null],
    ['同一运行', receipt => ({ ...receipt, qa_run_id: developmentRun })],
    ['同一执行者', receipt => ({ ...receipt, qa_actor: 'headed:developer' })],
    ['开发身份不吻合', receipt => ({ ...receipt, development_actor: 'headed:other' })],
    ['错 base', receipt => ({ ...receipt, base: 'f'.repeat(40) })],
    ['旧 HEAD', receipt => ({ ...receipt, head: 'f'.repeat(40) })],
    ['错 PLAY 版本', receipt => ({ ...receipt, source_revision: 'f'.repeat(40) })],
    ['错冻结 DoD', receipt => ({ ...receipt, evidence: [{ ...receipt.evidence[0], criterion: '改写 DoD' }] })],
    ['缺 Codex 运行记录', receipt => ({ ...receipt, codex: null })],
    ['同一 Codex 会话', receipt => ({ ...receipt, codex: { ...receipt.codex,
      head: { ...receipt.codex.head, thread_id: receipt.codex.base.thread_id } } })],
    ['FAIL', receipt => ({ ...receipt, verdict: 'FAIL' })],
  ])('阻断 %s', async (_label, change) => {
    const response = await check(change);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
  });
});
