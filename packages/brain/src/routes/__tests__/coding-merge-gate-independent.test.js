import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readCandidateF1Impact } from '../../f1-authority-source/candidate-impact.js';
import * as f1Source from '../../f1-authority-source/source.js';
const unitTransaction=async(db,_id,action)=>action(db);
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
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
          fetchFn:async url=>({ok:true,json:async()=>String(url).includes('/files?') ? files
            : String(url).endsWith('/git/ref/heads/main') ? {ref:'refs/heads/main',object:{type:'commit',sha:realBase}} : pull}),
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

it('有头原单仅在同版独立报告明确列出发布后只读项时准入，结单仍待验', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const row = accepted();
  const { coding_pathway_selection: selection, ship_candidate: candidate } = row.result;
  delete row.result.coding_pathway_verification;
  Object.assign(row, { claimed_by: selection.actor, executor_kind: 'headed-session',
    payload: { headed_manual:'true', base_sha:base, repo:'cecelia', orchestrator:'headed-session' } });
  const pending = '发布后只读核对现役版本';
  selection.acceptance.push(pending);
  const report = { ...artifact, verifier:'qa', head_sha:head, base_sha:base, result:'PASS', command:'verify', comment_id:789, after_merge:[pending] };
  candidate.evidence = [report];
  candidate.dod_evidence = { [selection.acceptance[0]]: artifact.sha256 };
  const app = express();
  app.use(createCodingMergeGateRouter({ pool:{query:async()=>({rows:[row]})}, verifyPull:async()=>true,
    readCandidateImpact:async()=>({required:false}), transaction:unitTransaction }));
  const verify = () => request(app).get('/candidate/independent').query({...match,base}).set('Authorization','Bearer '+token);
  try {
    const result = await verify();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({verdict:'pass',independent:{verifier:'qa',pending_criteria:[pending]}});
    const { hasCompleteCodingPathwayEvidence } = await import('../../lib/coding-pathway-completion.js');
    expect(hasCompleteCodingPathwayEvidence(row)).toBe(false);
    delete report.comment_id;
    expect((await verify()).status).toBe(409);
    report.comment_id = 789;
    for (const approval of [undefined, [], ['other'], [pending, pending]]) {
      report.after_merge = approval;
      expect((await verify()).status).toBe(409);
    }
    report.after_merge = [pending];
    selection.acceptance.push('未验证的业务');
    report.after_merge.push('未验证的业务');
    expect((await verify()).status).toBe(409);
    selection.acceptance.pop();
    report.after_merge.pop();
    row.executor_kind = 'external-worker';
    expect((await verify()).status).toBe(409);
  } finally { vi.unstubAllEnvs(); }
});
