import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { codingStageReceipt } from './helpers/coding-pathway-receipt.js';

const repo = 'perfectuser21/zenithjoy-skills';
const id = 'd85be475-3377-472b-8480-98af3bf94481';
const route = '23b11953-f79c-4285-9569-61c56ac00247';
const actor = 'headed:developer';
const base = 'd'.repeat(40);
const head = 'a'.repeat(40);
const branch = 'cp-1210-skills-entry';
const url = `https://github.com/${repo}/pull/41`;
const token = 'fixture-internal-token';
const query = { repo, pr: '41', base, head };

describe('已登记仓库的有头候选', () => {
  let app, pool, network, task, physicalRoute, remoteBase;
  const get = (path = '/candidate', args = query) =>
    request(app).get(path).query(args).set('Authorization', `Bearer ${token}`);
  beforeEach(() => {
    const result = codingStageReceipt(id);
    result.ship_candidate = { ...result.ship_candidate, repo, pr_url: url };
    result.coding_pathway_stage_verification.pr_url = url;
    for (const object of [result.coding_pathway_selection, result.coding_pathway_stage_verification]) {
      object.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
    }
    task = { id, status: 'in_progress', claimed_by: actor, executor_kind: 'headed-session', task_type: 'dev', result,
      payload: { repo: 'zenithjoy-skills', routing_receipt_id: route, branch, base_sha: base } };
    physicalRoute = true;
    remoteBase = base;
    pool = { query: vi.fn(async sql => ({ rows: sql.includes('map_scope_repositories') ? (physicalRoute ? [{ id: route }] : []) : [task] })) };
    network = vi.fn(async target => Response.json(String(target).includes('/pulls/') ? {
      number: 41, html_url: url, state: 'open', draft: false, merged: false,
      head: { ref: branch, sha: head, repo: { full_name: repo } },
      base: { ref: 'develop', sha: base, repo: { full_name: repo, default_branch: 'develop' } },
    } : { ref: 'refs/heads/develop', object: { type: 'commit', sha: remoteBase } }));
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    vi.stubEnv('GITHUB_TOKEN', 'fixture-github-token');
    vi.stubGlobal('fetch', network);
    app = express().use(createCodingMergeGateRouter({ pool }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('原任务和物理仓登记匹配后，实查 PR 的当前默认分支、候选和基线', async () => {
    const response = await get().expect(200);
    expect(response.body).toMatchObject({ task_id: id, repo, pr: 41, base, head, verdict: 'pass' });
    expect(network.mock.calls.map(([target]) => String(target))).toEqual([
      `https://api.github.com/repos/${repo}/pulls/41`, `https://api.github.com/repos/${repo}/git/ref/heads/develop`,
    ]);
  });

  it.each(['登记缺失', '原单 owner 已变化', '开发分支不匹配', '原单基线变化', 'GitHub 默认分支已移动'])('拒绝%s', async reason => {
    if (reason === '登记缺失') physicalRoute = false;
    if (reason === '原单 owner 已变化') task.claimed_by = 'headed:other';
    if (reason === '开发分支不匹配') task.payload.branch = 'cp-other';
    if (reason === '原单基线变化') task.payload.base_sha = 'c'.repeat(40);
    if (reason === 'GitHub 默认分支已移动') remoteBase = 'b'.repeat(40);
    await get().expect(409);
  });
  it('有头候选资格不开放独立 QA 或无基线查询', async () => {
    await get('/candidate/independent').expect(400);
    await get('/candidate', { repo, pr: 41, head }).expect(400);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
