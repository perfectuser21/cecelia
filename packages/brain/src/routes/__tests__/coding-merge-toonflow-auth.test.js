import express from 'express';
import { rateLimit } from 'express-rate-limit';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { internalAuthOrLoopback } from '../../middleware/internal-auth.js';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from '../task-mutation-rate-limit.js';
import { codingReceipt } from './helpers/coding-pathway-receipt.js';

const number = 41;
const head = 'a'.repeat(40);
const base = 'd'.repeat(40);
const id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const developmentRun = '7ef5a4a6-55b4-4fa2-bc8d-eec909e5bd50';
const qaRun = '339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24';
const token = 'coding-merge-gate-fixture-internal-token';
const githubToken = 'coding-merge-gate-fixture-github-token';

describe('Toonflow 产品 CI 的限权凭据', () => {
  const scopedHeader = 'X-Toonflow-Poteto-Brain-Token';
  const scopedToken = 'toonflow-test-only-poteto-token';
  const toonflow = 'perfectuser21/zenithjoy-toonflow';
  const toonflowBranch = 'cp-toonflow-ordinary';
  const candidateUrl = `https://github.com/${toonflow}/pull/${number}`;
  const gate = '/api/brain/internal/coding-merge';
  const identity = { repo: toonflow, pr: number, head, base };
  const endpoints = [
    ['get', '/candidate'],
    ['get', '/candidate/independent'],
    ['post', '/candidate/independent/start'],
    ['get', '/candidate/independent/inspect'],
  ];

  let app, query, fetchGithub, dispatchQa, reconcileMerge, observeCiFailure, other;
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    vi.stubEnv('TOONFLOW_POTETO_BRAIN_TOKEN', scopedToken);
    vi.stubEnv('GITHUB_TOKEN', githubToken);
    const result = codingReceipt(id);
    const { coding_pathway_selection: selection, coding_pathway_verification: proof } = result;
    selection.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
    const artifact = { path: '/fixture/output.json', sha256: 'b'.repeat(64) };
    result.ship_candidate = { schema_version: 1, task_id: id, stage: 'candidate', actor: selection.actor,
      repo: toonflow, pr_number: number, head_sha: head, pr_url: candidateUrl, pr_state: 'OPEN',
      merged: false, evidence: [artifact] };
    Object.assign(proof, { actor: selection.actor, pr_url: candidateUrl, head_sha: head,
      source_revision: selection.source_revision,
      evidence: [{ criterion: selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }] });
    const row = {
      id, status: 'in_progress', task_type: 'codex_dev', result,
      payload: { repo: 'zenithjoy-toonflow', base_repo: toonflow, branch: toonflowBranch, base_sha: base,
        base_ref: 'refs/heads/master', map_scope: ['toonflow_managed_coding'], current_run_id: developmentRun },
    };
    query = vi.fn(async () => ({ rows: [row] }));
    const pull = {
      number, html_url: candidateUrl, state: 'open', draft: false, merged: false,
      head: { sha: head, ref: toonflowBranch, repo: { full_name: toonflow } },
      base: { sha: base, ref: 'master', repo: { full_name: toonflow, default_branch: 'master' } },
    };
    fetchGithub = vi.fn(async link => Response.json(String(link).endsWith('/git/ref/heads/master')
      ? { ref: 'refs/heads/master', object: { type: 'commit', sha: base } } : pull));
    vi.stubGlobal('fetch', fetchGithub);
    dispatchQa = vi.fn(async ({ action }) => ({ run_id: qaRun, status: action === 'start' ? 'accepted' : 'running' }));
    reconcileMerge = vi.fn(async () => ({}));
    observeCiFailure = vi.fn();
    other = vi.fn((_req, res) => res.sendStatus(204));
    app = express();
    app.use(express.json());
    app.use(gate, createCodingMergeGateRouter({
      pool: { query }, dispatchQa, reconcileMerge, observeCiFailure, ensureRecoveryAllowed: () => {},
    }));
    app.get('/internal/unrelated', rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS), internalAuthOrLoopback, other);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function call(method, endpoint, params = identity) {
    return request(app)[method](gate + endpoint).query(params).set(scopedHeader, scopedToken);
  }

  it('只允许候选、读取签名、启动和检查，沿用同仓、master 及原任务核验', async () => {
    await call('get', '/candidate').expect(200);
    await call('get', '/candidate/independent').expect(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
    await call('post', '/candidate/independent/start', { ...identity, task_id: id }).expect(202);
    await call('get', '/candidate/independent/inspect', { ...identity, task_id: id }).expect(200);
    expect(query).toHaveBeenCalledTimes(4);
    expect(fetchGithub).toHaveBeenCalledTimes(6);
    expect(dispatchQa.mock.calls.map(([argument]) => argument.action)).toEqual(['start', 'inspect']);
    await call('post', '/candidate/independent/start', { ...identity, base: '0'.repeat(40) }).expect(409);
    await call('get', '/candidate/independent/inspect', { ...identity, task_id: '2d67a50b-c2bb-4152-9c44-4e1a6f4a2e16' }).expect(409);
    expect(dispatchQa).toHaveBeenCalledTimes(2);
  });

  it('四个专用入口拒绝跨仓、重复字段、未知字段和错误凭据且不读取原单', async () => {
    for (const [method, endpoint] of endpoints) {
      for (const repo of ['perfectuser21/zenithjoy-workspace', 'perfectuser21/cecelia', 'other/zenithjoy-toonflow']) {
        await call(method, endpoint, { ...identity, repo }).expect(403);
      }
      await call(method, endpoint, { ...identity, repo: [toonflow, toonflow] }).expect(400);
      await call(method, endpoint, { ...identity, head: [head, head] }).expect(400);
      await call(method, endpoint, { ...identity, ignored: 'unknown-field' }).expect(400);
      await call(method, endpoint).set(scopedHeader, 'invalid-scoped-token').expect(401);
    }
    expect(query).not.toHaveBeenCalled();
    expect(dispatchQa).not.toHaveBeenCalled();
  });

  it('专用凭据无法 POST 写签名、恢复、修复结单、访问其他内部 API 或使用 HEAD/非规范路径', async () => {
    await call('post', '/candidate/independent').send({ independent_e2e: { body: 'test', signature: 'test' } }).expect(401);
    await call('post', '/reconcile').send({ task_id: id }).expect(401);
    await call('post', '/recover-ci').send({}).expect(401);
    await call('head', '/candidate').expect(401);
    await call('get', '/Candidate').expect(401);
    await call('get', '/candidate/').expect(401);
    await request(app).get('/internal/unrelated').set(scopedHeader, scopedToken).expect(401);
    for (const effect of [query, dispatchQa, reconcileMerge, observeCiFailure, other]) expect(effect).not.toHaveBeenCalled();
  });

  it('专用未配置、撞全局和错误认证头均拒绝，原服务继续授权', async () => {
    vi.stubEnv('TOONFLOW_POTETO_BRAIN_TOKEN', '');
    await call('get', '/candidate').expect(401);
    vi.stubEnv('TOONFLOW_POTETO_BRAIN_TOKEN', token);
    await call('get', '/candidate').set(scopedHeader, token).expect(401);
    await request(app).get(gate + '/candidate').query(identity)
      .set('X-Internal-Token', scopedToken).expect(401);
    await request(app).get(gate + '/candidate').query(identity)
      .set('X-Internal-Token', token).expect(200);
    await request(app).get('/internal/unrelated').set('Authorization', `Bearer ${token}`).expect(204);
    expect(query).toHaveBeenCalledTimes(1);
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    vi.stubEnv('TOONFLOW_POTETO_BRAIN_TOKEN', scopedToken);
    await call('get', '/candidate').expect(401);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
