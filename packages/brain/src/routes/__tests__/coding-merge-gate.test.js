import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCandidateF1Impact } from '../../f1-authority-source/candidate-impact.js';
import * as f1Source from '../../f1-authority-source/source.js';
const unitTransaction=async(db,_id,action)=>action(db);
import express from 'express';
import {legacyTask} from './helpers/legacy-executor-task.js';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from '../task-mutation-rate-limit.js';
import { codingReceipt, codingStageReceipt, withLegacySelectionFields } from './helpers/coding-pathway-receipt.js';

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
const githubToken = 'coding-merge-gate-fixture-github-token';
const verifiedPull = () => ({
  number, html_url: url, state: 'open', draft: false, merged: false,
  head: { sha: head, repo: { full_name: repo } },
  base: { ref: 'main', sha: base, repo: { full_name: repo, default_branch: 'main' } },
});
const verifiedMain = () => ({ ref: 'refs/heads/main', object: { type: 'commit', sha: base } });
const githubIdentityResponse = async url => Response.json(String(url).endsWith('/git/ref/heads/main') ? verifiedMain() : verifiedPull());

function accepted(taskId = id) {
  const result = codingReceipt(taskId);
  result.coding_pathway_selection.source_revision = poteto;
  const { actor, acceptance } = result.coding_pathway_selection;
  result.ship_candidate = { schema_version:1, task_id:taskId, stage:'candidate', actor, repo, pr_number:number,
    head_sha:head, pr_url:url, pr_state:'OPEN', merged:false, evidence:[artifact] };
  Object.assign(result.coding_pathway_verification, {
    actor, pr_url:url, head_sha:head, source_revision:poteto, evidence:[{criterion:acceptance[0],ref:artifact.path,sha256:artifact.sha256}],
  });
  return { canonical_f1_required:false,canonical_f1_route_valid:true,id: taskId, status:'in_progress', task_type:'dev', payload:{}, result };
}

describe('合并前原单校验入口', () => {
  const pool = { query: vi.fn() };
  const fetchGithub = vi.fn();
  const getCandidate = query => request(app).get(path).query(query).set('Authorization', `Bearer ${token}`);
  let app;
  beforeEach(() => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    vi.stubEnv('GITHUB_TOKEN', githubToken);
    vi.stubGlobal('fetch', fetchGithub);
    fetchGithub.mockReset();
    fetchGithub.mockImplementation(githubIdentityResponse);
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rows:[accepted()] });
    app = express();
    app.use(createCodingMergeGateRouter({readCandidateImpact:async()=>({required:false}),transaction:unitTransaction, pool }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('Workspace 后置凭证入口先鉴权并在输入或证据缺失时拒绝写入', async () => {
    const route = '/candidate/independent/workspace/post-merge';
    const postApp = express();
    postApp.use(express.json(), createCodingMergeGateRouter({readCandidateImpact:async()=>({required:false}),transaction:unitTransaction, pool }));
    await request(postApp).post(route).send({ task_id: id }).expect(401);
    await request(postApp).post(route).set('Authorization', `Bearer ${token}`).send({ task_id: 'invalid' })
      .expect(400, { code: 'WORKSPACE_POST_MERGE_INPUT_INVALID' });
    await request(postApp).post(route).set('Authorization', `Bearer ${token}`).send({ task_id: id })
      .expect(409, { code: 'WORKSPACE_POST_MERGE_UNVERIFIED' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('仅交 PR 的授权不能换取合并许可', async () => {
    const row = accepted();
    row.payload.delivery_scope = 'pr_only';
    pool.query.mockResolvedValue({ rows: [row] });
    await getCandidate(match).expect(409, { verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_UNVERIFIED' });
    expect(fetchGithub).not.toHaveBeenCalled();
  });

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
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it('要求认证后才核验 PR 和原单', async () => {
    await request(app).get(path).query({ ...match, base }).expect(401);
    expect(pool.query).not.toHaveBeenCalled();
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it.each([[''], ['main'], ['f'.repeat(39)], [[base, base]]])('拒绝无效的 base（%j）', async invalidBase => {
    await getCandidate({ ...match, base: invalidBase }).expect(400);
    expect(pool.query).not.toHaveBeenCalled();
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it('从固定 GitHub API 核验并回显精确的 base', async () => {
    const response = await getCandidate({ ...match, base }).expect(200);
    expect(response.body).toEqual({
      verdict: 'pass', task_id: id, repo, pr: number, head, base, playbook: 'bug-fix', source_revision: poteto,
    });
    expect(fetchGithub).toHaveBeenCalledTimes(2);
    expect(fetchGithub).toHaveBeenCalledWith(new URL(`https://api.github.com/repos/${repo}/pulls/${number}`), expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: `Bearer ${githubToken}` }),
    }));
  });

  it('checks an ordinary Toonflow candidate against the original exact master and branch', async () => {
    const toonflow = 'perfectuser21/zenithjoy-toonflow';
    const candidateUrl = `https://github.com/${toonflow}/pull/${number}`;
    const branch = 'cp-toonflow-ordinary';
    const row = accepted();
    row.task_type = 'codex_dev';
    row.payload = { repo: 'zenithjoy-toonflow', base_repo: toonflow, branch, base_sha: base,
      base_ref: 'refs/heads/master', map_scope: ['toonflow_managed_coding'] };
    Object.assign(row.result.ship_candidate, { repo: toonflow, pr_url: candidateUrl });
    row.result.coding_pathway_verification.pr_url = candidateUrl;
    pool.query.mockResolvedValue({ rows: [row] });
    const pull = { ...verifiedPull(), html_url: candidateUrl,
      head: { sha: head, ref: branch, repo: { full_name: toonflow } },
      base: { ...verifiedPull().base, ref: 'master', repo: { full_name: toonflow, default_branch: 'master' } },
    };
    let currentMaster = base;
    fetchGithub.mockImplementation(async url => Response.json(String(url).endsWith('/git/ref/heads/master')
      ? { ref: 'refs/heads/master', object: { type: 'commit', sha: currentMaster } } : pull));
    await getCandidate({ repo: toonflow, pr: number, head, base }).expect(200);
    const calls = fetchGithub.mock.calls.map(([url]) => url);
    expect(calls).toHaveLength(2);
    expect(calls.every(url => url instanceof URL && url.origin === 'https://api.github.com' && !url.search && !url.hash)).toBe(true);
    expect(calls.map(url => url.pathname)).toEqual([`/repos/${toonflow}/pulls/${number}`, `/repos/${toonflow}/git/ref/heads/master`]);
    // GitHub may still return the old PR base while refs/heads/master already advanced.
    currentMaster = 'e'.repeat(40);
    await getCandidate({ repo: toonflow, pr: number, head, base }).expect(409, {
      verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH',
    });
    currentMaster = base;
    pull.head.ref = 'cp-other-task';
    await getCandidate({ repo: toonflow, pr: number, head, base }).expect(409);
    await getCandidate({ repo: toonflow, pr: number, head, base: 'f'.repeat(40) }).expect(409);
    await getCandidate({ repo: toonflow, pr: number, head }).expect(400);
  });

  it.each([
    ['原单不存在', [], 'CODING_MERGE_CANDIDATE_MISSING'],
    ['匹配多原单', [accepted(), accepted()], 'CODING_MERGE_TASK_AMBIGUOUS'],
    ['原单无凭证', [{ ...accepted(), result: {} }], 'CODING_MERGE_CANDIDATE_UNVERIFIED'],
  ])('查询 GitHub 前拒绝%s', async (_reason, rows, code) => {
    pool.query.mockResolvedValue({ rows });
    await getCandidate({ ...match, base }).expect(409, { verdict: 'blocked', code });
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it('区分同一 PR 的已登记旧 HEAD 与缺失候选', async () => {
    const row = accepted();
    row.result.ship_candidate.head_sha = 'c'.repeat(40);
    pool.query.mockResolvedValue({ rows: [row] });
    await getCandidate({ ...match, base }).expect(409, { verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_HEAD_MISMATCH' });
    expect(fetchGithub).not.toHaveBeenCalled();
    await getCandidate(match).expect(409, { verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_UNVERIFIED' });
  });

  it('候选 URL 损坏时仍通过登记仓库和 PR 编号识别旧 HEAD', async () => {
    const row = accepted();
    delete row.result.ship_candidate.pr_url;
    row.result.ship_candidate.head_sha = 'c'.repeat(40);
    pool.query.mockImplementation(async (sql, parameters) => ({
      rows: sql.includes("result #>> '{ship_candidate,pr_number}' = $4")
        && parameters[1] === repo && parameters[3] === String(number) ? [row] : [],
    }));
    await getCandidate({ ...match, base }).expect(409, { verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_HEAD_MISMATCH' });
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it.each([
    ['错误编号', pull => { pull.number += 1; }],
    ['错误 URL', pull => { pull.html_url += '0'; }],
    ['已关闭', pull => { pull.state = 'closed'; }],
    ['草稿', pull => { pull.draft = true; }],
    ['已合并', pull => { pull.merged = true; }],
    ['非主分支', pull => { pull.base.ref = 'other'; }],
    ['默认分支改变', pull => { pull.base.repo.default_branch = 'other'; }],
    ['不同源仓库', pull => { pull.head.repo.full_name = 'external/fork'; }],
    ['不同目标仓库', pull => { pull.base.repo.full_name = 'external/fork'; }],
    ['过期 HEAD', pull => { pull.head.sha = 'c'.repeat(40); }],
    ['过期 base', pull => { pull.base.sha = 'c'.repeat(40); }],
    ['缺失目标仓库', pull => { pull.base.repo = null; }],
  ])('拒绝 GitHub PR 不符（%s）', async (_reason, mutate) => {
    const pull = verifiedPull();
    mutate(pull);
    fetchGithub.mockResolvedValueOnce(Response.json(pull));
    await getCandidate({ ...match, base }).expect(409, { verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH' });
  });

  it.each([404, 503])('GitHub HTTP %s 映射为未能核验', async status => {
    fetchGithub.mockResolvedValueOnce(new Response(null, { status }));
    await getCandidate({ ...match, base }).expect(503, { verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
  });

  it('GitHub 连接失败时返回 503', async () => {
    fetchGithub.mockRejectedValueOnce(new TypeError('network unavailable'));
    await getCandidate({ ...match, base }).expect(503, { verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
  });

  it('真实冻结executor.actor原schema经认证HTTP子集核验保留原两项待验', async () => {
    const row={...legacyTask(),canonical_f1_required:false,canonical_f1_route_valid:true};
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

  it('历史冻结字段在认证入口只读核验同仓原候选，错仓和冲突字段拒绝', async () => {
    const row = stagedCandidate();
    row.claimed_by = row.result.ship_candidate.actor;
    withLegacySelectionFields(row.result);
    const frozen = structuredClone(row);
    pool.query.mockResolvedValue({ rows: [row] });
    const verify = identity => request(app).get(path).query(identity).set('Authorization', `Bearer ${token}`);
    const response = await verify(match).expect(200);
    expect(response.body).toMatchObject({
      stage: 'candidate', playbook: 'bug-fix', source_revision: poteto,
      pending_criteria: ['合并后镜像验收', '合并后站点验收'],
    });
    expect(row).toEqual(frozen);
    await verify({ ...match, repo: 'perfectuser21/zenithjoy-workspace' }).expect(409);
    row.result.coding_pathway_selection.playbook = 'feature';
    await verify(match).expect(409);
  });

  it('认证候选入口核验冻结 original_executor 和当前认领者', async () => {
    const row = stagedCandidate();
    const selection = row.result.coding_pathway_selection;
    row.claimed_by = selection.actor;
    Object.assign(selection, {
      original_executor: selection.actor, playbook: 'feature', play: 'feature',
      upstream_sha: 'e'.repeat(40), playbook_sha256: 'f'.repeat(64),
    });
    delete selection.actor;
    row.result.coding_pathway_stage_verification.playbook = 'feature';
    const frozen = structuredClone(row);
    pool.query.mockResolvedValue({ rows: [row] });
    const verify = () => request(app).get(path).query(match).set('Authorization', `Bearer ${token}`);
    const response = await verify().expect(200);
    expect(response.body).toMatchObject({
      stage: 'candidate', playbook: 'feature', source_revision: poteto,
      pending_criteria: ['合并后镜像验收', '合并后站点验收'],
    });
    expect(row).toEqual(frozen);
    row.claimed_by = null;
    await verify().expect(409);
    row.claimed_by = selection.original_executor;
    selection.actor = selection.original_executor;
    await verify().expect(409);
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

it('研发失败由原负责人看护，旧续派接口不再受理', async () => {
  const app = express();
  const pool = { query: vi.fn() };
  app.use(createCodingMergeGateRouter({ pool }));
  await request(app).post('/recover-ci').set('Authorization', 'Bearer ' + token).expect(404);
  expect(pool.query).not.toHaveBeenCalled();
});

describe('独立验证合并孤儿恢复入口', () => {
  it('只接受内部认证和显式 task id，并返回幂等恢复回执', async () => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    const reconcileMerge = vi.fn(async ({ taskId }) => ({
      status: 'completed', merge_sha: 'f'.repeat(40), replay: false, receipt: { task_id: taskId },
    }));
    const app = express();
    app.use(express.json());
    app.use(createCodingMergeGateRouter({readCandidateImpact:async()=>({required:false}),transaction:unitTransaction, pool: {}, reconcileMerge }));
    await request(app).post('/reconcile').send({ task_id: id }).expect(401);
    const response = await request(app).post('/reconcile').set('Authorization', `Bearer ${token}`)
      .send({ task_id: id }).expect(200);
    expect(response.body).toMatchObject({ success: true, status: 'completed', replay: false });
    expect(reconcileMerge).toHaveBeenCalledWith(expect.objectContaining({ taskId: id }));
    vi.unstubAllEnvs();
  });
});

describe('独立合并验收入口', () => {
  const check = async (change = receipt => receipt, options = {}) => {
    const row = options.row ?? accepted();
    row.payload = { base_sha: base, ...(options.headed ? {} : { mode: 'headless', current_run_id: developmentRun }) };
    const target = options.toonflow ? 'perfectuser21/zenithjoy-toonflow' : repo;
    const candidateUrl = `https://github.com/${target}/pull/${number}`;
    const identity = { ...match, repo: target };
    if (options.toonflow) {
      row.task_type = 'codex_dev';
      Object.assign(row.payload, { repo: 'zenithjoy-toonflow', base_repo: target, base_ref: 'refs/heads/master',
        branch: 'cp-toonflow-ordinary', map_scope: ['toonflow_managed_coding'] });
      Object.assign(row.result.ship_candidate, { repo: target, pr_url: candidateUrl });
      row.result.coding_pathway_verification.pr_url = candidateUrl;
      vi.stubGlobal('fetch', async url => Response.json(String(url).endsWith('/git/ref/heads/master')
        ? { ref: 'refs/heads/master', object: { type: 'commit', sha: base } }
        : { ...verifiedPull(), html_url: candidateUrl,
          head: { sha: head, ref: row.payload.branch, repo: { full_name: target } },
          base: { ref: 'master', sha: base, repo: { full_name: target, default_branch: 'master' } } }));
    }
    const selection = row.result.coding_pathway_selection;
    const receipt = change({
      schema_version: 'poteto-independent-e2e/v1', task_id: id, repo: target, pr: number, base, head,
      development_run_id: options.headed ? null : developmentRun, development_actor: row.result.ship_candidate.actor,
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
      row.result.independent_e2e = receipt;
    } else {
      row.result.ship_candidate.reviewer = { actor: 'codex:qa', verdict: 'PASS' };
    }
    const app = express();
    const query = options.query ?? (async () => ({ rows: [row] }));
    app.use(express.json());
    app.use(createCodingMergeGateRouter({readCandidateImpact:async()=>({required:false}),transaction:unitTransaction, pool: { query: (...args) => query(row, ...args) } }));
    return request(app).get('/candidate/independent')
      .query({ ...identity, base: options.base ?? base, ...(options.taskId ? { task_id: options.taskId } : {}) })
      .set('Authorization', `Bearer ${token}`);
  };

  beforeEach(() => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    vi.stubEnv('GITHUB_TOKEN', githubToken);
    vi.stubGlobal('fetch', githubIdentityResponse);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('Toonflow 仅从原运行、真实 master 和 HEAD 读回历史证据', async () => {
    expect((await check(undefined, { toonflow: true })).status).toBe(200);
    expect((await check(receipt => ({ ...receipt, development_run_id: qaRun }), { toonflow: true })).status).toBe(409);
  });

  it('按原记录核对历史分期授权', async () => {
    const row = accepted();
    row.result = codingStageReceipt(id);
    row.result.coding_pathway_selection.source_revision = poteto;
    const stage = row.result.coding_pathway_stage_verification;
    stage.source_revision = poteto;
    const approval = '9'.repeat(64);
    const receiptWith = digest => proof => ({
      ...proof, stage_approval_sha256: digest,
      evidence: [...proof.evidence, ...stage.pending_criteria.map((criterion,index) => ({ criterion, pending: 'after_merge',
        ...(index === 0 && { stage_approval_sha256:digest }) }))],
    });
    expect((await check(receiptWith(approval), { row, headed: true })).status).toBe(409);
    row.result.qa_stage_seal = { task_id: id, repo, pr_url: url, pr: number, base, head,
      qa_run_id: qaRun, approval_sha256: approval, approved_criteria: stage.pending_criteria.slice(0,1) };
    expect((await check(receiptWith(approval), { row, headed: true })).status).toBe(200);
    expect((await check(receiptWith('8'.repeat(64)), { row, headed: true })).status).toBe(409);
    row.result.qa_stage_seal.approved_criteria = [...stage.pending_criteria];
    expect((await check(receiptWith(approval), { row, headed: true })).status).toBe(409);
  });


  it.each([['post', ''], ['post', '/start'], ['get', '/inspect']])('退役的独立验签接口 %s %s 不再查库或派发', async (method, action) => {
    const pool = { query: vi.fn() };
    const app = express();
    app.use(createCodingMergeGateRouter({pool}));
    await request(app)[method]('/candidate/independent' + action).query({ ...match, base })
      .set('Authorization', 'Bearer ' + token).expect(404);
    expect(pool.query).not.toHaveBeenCalled();
  });
  it('只接受绑定当前候选、原单和冻结 DoD 的独立运行证明', async () => {
    const response = await check(undefined, { taskId: id });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ verdict: 'pass', independent: { qa_run_id: qaRun, verdict: 'PASS', base, head } });
  });

  it('独立证据沿用历史执行者认领与固定 pstack 版本', async () => {
    const row = accepted();
    const selection = row.result.coding_pathway_selection;
    row.claimed_by = selection.actor;
    Object.assign(selection, {
      original_executor: selection.actor, playbook: 'feature', play: 'feature',
      upstream_sha: 'e'.repeat(40), playbook_sha256: 'f'.repeat(64),
    });
    delete selection.actor;
    row.result.coding_pathway_verification.playbook = 'feature';
    const options = { row, headed: true };
    expect((await check(undefined, options)).status).toBe(200);
    expect((await check(receipt => ({ ...receipt, source_revision: selection.upstream_sha }), options)).status).toBe(409);
    row.claimed_by = null;
    expect((await check(undefined, options)).status).toBe(409);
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

  it('接受有头开发当前基线的新证据，不要求虚构派发编号', async () => {
    const currentBase = 'e'.repeat(40);
    vi.stubGlobal('fetch', async url => Response.json(String(url).endsWith('/git/ref/heads/main')
      ? { ...verifiedMain(), object: { type: 'commit', sha: currentBase } }
      : { ...verifiedPull(), base: { ...verifiedPull().base, sha: currentBase } }));
    const response = await check(receipt => ({ ...receipt, base: currentBase }), { base: currentBase, headed: true });
    expect(response.status).toBe(200);
    expect(response.body.independent.base).toBe(currentBase);
  });

  it('只接受独立验证且候选明确登记的后置项', async () => {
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

  it('旧证据封装仅供审计', async () => {
    expect((await check(() => ({ body: 'old', signature: 'old' }))).status).toBe(409);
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

describe('F1 路由与事务单元边界',()=>{
  beforeEach(()=>{vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);vi.stubEnv('GITHUB_TOKEN',githubToken);vi.stubGlobal('fetch',githubIdentityResponse);});
  afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
  const fixture=(options={})=>{
    const row={...accepted(),canonical_f1_required:true,canonical_f1_route_valid:true};
    const pool={query:vi.fn(async()=>({rows:[row]}))};
    const transaction=vi.fn(unitTransaction);
    const authority={schema_version:'f1-authority/v1',digest:'9'.repeat(64)};
    const source=vi.spyOn(f1Source,'readF1AuthorityForTask').mockResolvedValue(authority);
    const registry=vi.spyOn(f1Source,'readF1Registry').mockResolvedValue({registry_sha256:'8'.repeat(64)});
    const app=express();app.use(express.json());
    app.use(createCodingMergeGateRouter({readCandidateImpact:async()=>({required:false}),pool,transaction,...options}));
    return {app,row,pool,transaction,authority,source,registry};
  };

  it.each([undefined,'not-a-sha'])('F1 的普通 candidate 入口也要求有效 base（%s）',async baseValue=>{
    const f=fixture();
    const response=await request(f.app).get('/candidate').query({...match,...(baseValue===undefined?{}:{base:baseValue})}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('CODING_MERGE_IDENTITY_INVALID');

  });

  it('authority 查询缺 base 时不查库也不进入事务',async()=>{
    const f=fixture();
    const response=await request(f.app).get('/candidate/authority').query(match).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(400);expect(f.pool.query).not.toHaveBeenCalled();expect(f.transaction).not.toHaveBeenCalled();
  });

  it('失效的 canonical route 不得借非 F1 alias 放行',async()=>{
    const f=fixture();f.row.canonical_f1_required=false;f.row.canonical_f1_route_valid=false;
    const response=await request(f.app).get('/candidate').query(match).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(409);expect(response.body.code).toBe('F1_AUTHORITY_UNAVAILABLE');
    expect(f.source).not.toHaveBeenCalled();
  });

  it('事务内重新读回失效路由，拒绝首次查询留下的旧合法候选',async()=>{
    const f=fixture();
    f.pool.query.mockResolvedValueOnce({rows:[{...f.row}]}).mockResolvedValueOnce({rows:[{...f.row,canonical_f1_route_valid:false}]});
    const response=await request(f.app).get('/candidate').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(409);expect(response.body.code).toBe('F1_AUTHORITY_UNAVAILABLE');
    expect(f.transaction).toHaveBeenCalledWith(f.pool,id,expect.any(Function));expect(f.pool.query).toHaveBeenCalledTimes(2);
    expect(f.source).not.toHaveBeenCalled();
  });

  it('从事务内读回真实 F1 来源',async()=>{
    const f=fixture();
    const response=await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(response.body.authority).toEqual(f.authority);
    expect(f.pool.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'),['existing-factory-consumer-evidence']);
    expect(f.registry).toHaveBeenCalledWith(f.pool,{lock:true});
  });

  it('实际 diff 要求 F1 时忽略 declared false 并拒绝缺失权威来源',async()=>{
    const f=fixture({readCandidateImpact:async()=>({required:true,provenance:{base_revision:base}})});
    f.row.canonical_f1_required=false;f.row.payload.map_scope={capability_ids:[]};
    f.source.mockRestore();
    const response=await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(409);expect(response.body.code).toBe('F1_AUTHORITY_UNAVAILABLE');
    expect(f.registry).toHaveBeenCalledWith(f.pool,{lock:true});
  });

  it.each([
    [['scripts/ci/__tests__/basic-workflow.test.mjs'], 200],
    [['scripts/ci/__tests__/basic-workflow.test.mjs', 'scripts/dev/worktree/worktree-manage.sh'], 409],
    [['scripts/ci/../dev/worktree/worktree-manage.sh'], 409],
  ])('实际候选差异必须属于冻结的测试写域 %j', async (changed_files, status) => {
    const scope = { resolver:'director-cecelia-f1-v1', domain_version:1, status:'frozen',
      exact_paths:['scripts/ci/__tests__/basic-workflow.test.mjs'], path_prefixes:['scripts/ci/__tests__/director-ci/'] };
    const f = fixture({
      readCandidateImpact:async()=>({required:false,provenance:{kind:'github_pr_files',repo,pr:number,
        base_revision:base,head_revision:head,changed_files}}),
      verifyScopedAuthority:async()=>true,
      readScopeReceipt:async()=>({evidence:{director_coding_scope:scope}}),
    });
    f.row.payload.director_coding_scope = scope;
    const response = await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(status);
    if (status === 409) expect(response.body.code).toBe('DIRECTOR_F1_SCOPE_VIOLATION');
  });

  it('真实 Git 重命名候选通过正式差异读取后被写域门拒绝', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'director-scope-diff-'));
    const git = (...args) => execFileSync('/usr/bin/git', ['-C', directory, ...args], { encoding:'utf8',
      env:{ PATH:'/usr/bin:/bin', HOME:'/nonexistent', GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@invalid',
        GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@invalid' } }).trim();
    try {
      git('init', '-b', 'main');
      const oldPath = 'scripts/ci/__tests__/basic-workflow.test.mjs', newPath = 'scripts/dev/worktree/moved.test.mjs';
      mkdirSync(dirname(join(directory, oldPath)), {recursive:true});
      mkdirSync(dirname(join(directory, newPath)), {recursive:true});
      writeFileSync(join(directory, oldPath), 'fixture content');
      git('add', '.');
      const realBase = git('commit-tree', git('write-tree'), '-m', 'base');
      git('mv', oldPath, newPath);
      git('add', '-A');
      const realHead = git('commit-tree', git('write-tree'), '-p', realBase, '-m', 'head');
      const [status, previous_filename, filename] = git('diff', '--name-status', '-M', realBase, realHead).split('\t');
      expect(status).toMatch(/^R/);
      const files = [{status:'renamed', previous_filename, filename}];
      const pull = {number, state:'open', merged:false, base:{repo:{full_name:repo}, ref:'main', sha:realBase},
        head:{sha:realHead}, changed_files:files.length};
      const scope = {resolver:'director-cecelia-f1-v1',domain_version:1,status:'frozen',
        exact_paths:[oldPath],path_prefixes:['scripts/ci/__tests__/director-ci/']};
      const f = fixture({verifyPull:async()=>true, verifyScopedAuthority:async()=>true,
        readScopeReceipt:async()=>({evidence:{director_coding_scope:scope}}),
        readCandidateImpact:(db,identity)=>readCandidateF1Impact(db,identity,{
          resolveToken:async()=> 'fixture-token',
          radius:async()=>({freshness:{status:'fresh'},affected_nodes:[],unclaimed_files:[]}),
          fetchFn:async url=>({ok:true,json:async()=>String(url).includes('/files?') ? files : pull}),
        })});
      f.row.payload.director_coding_scope = scope;
      f.row.result.ship_candidate.head_sha = realHead;
      f.row.result.coding_pathway_verification.head_sha = realHead;
      const response = await request(f.app).get('/candidate').query({repo,pr:number,head:realHead,base:realBase})
        .set('Authorization',`Bearer ${token}`);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('DIRECTOR_F1_SCOPE_VIOLATION');
    } finally { rmSync(directory,{recursive:true,force:true}); }
  });

  it('普通历史编码候选没有范围收据时保持原有交付路径', async () => {
    const f = fixture({readScopeReceipt:async()=>null});
    f.row.task_type = 'codex_dev';
    const response = await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(200);
  });

  it('受限分支缺少收据时拒绝合并', async () => {
    const f = fixture({readScopeReceipt:async()=>null});
    f.row.task_type = 'codex_dev';
    f.row.payload.branch = 'cp-f1scope-v1-ci_tests-0123456789abcdef';
    const response = await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('DIRECTOR_F1_SCOPE_UNAVAILABLE');
  });

  it('已冻结的测试域被从任务中删除时不能绕过候选检查', async () => {
    const scope = { resolver:'director-cecelia-f1-v1', domain_version:1, status:'frozen',
      exact_paths:['scripts/ci/__tests__/basic-workflow.test.mjs'], path_prefixes:['scripts/ci/__tests__/director-ci/'] };
    const f = fixture({ readScopeReceipt:async()=>({evidence:{director_coding_scope:scope}}) });
    f.row.task_type = 'codex_dev';
    const response = await request(f.app).get('/candidate/authority').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('DIRECTOR_F1_SCOPE_UNAVAILABLE');
  });

  it('生产默认事务没有 connect 时失败，不回退到非事务 action',async()=>{
    const f=fixture({transaction:undefined});
    const response=await request(f.app).get('/candidate').query({...match,base}).set('Authorization',`Bearer ${token}`);
    expect(response.status).toBe(503);expect(response.body.code).toBe('CODING_MERGE_AUTHORITY_UNAVAILABLE');
    expect(f.pool.query).toHaveBeenCalledTimes(1);expect(f.source).not.toHaveBeenCalled();
  });
});
