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
