import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerTaskInspectionRoutes } from '../tasks-inspection.js';
import { codingReceipt } from './helpers/coding-pathway-receipt.js';

const repo = 'perfectuser21/cecelia';
const number = 41, head = 'a'.repeat(40), base = 'd'.repeat(40);
const id = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const developmentRun = '7ef5a4a6-55b4-4fa2-bc8d-eec909e5bd50';
const qaRun = '339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24';
const token = 'coding-merge-gate-fixture-internal-token';
const githubToken = 'coding-merge-gate-fixture-github-token';
const poteto = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const artifact = { path: '/fixture/output.json', sha256: 'b'.repeat(64) };

describe('Workspace 合并前只读验收回执', () => {
  const workspace = 'perfectuser21/zenithjoy-workspace';
  const pullUrl = `https://github.com/${workspace}/pull/${number}`;
  const endpoint = `/tasks/${id}/coding-merge-receipt`;
  const query = vi.fn();
  const fetchGithub = vi.fn();
  let app, row;

  beforeEach(() => {
    const result = codingReceipt(id);
    const selection = result.coding_pathway_selection;
    selection.source_revision = poteto;
    result.ship_candidate = { schema_version: 1, task_id: id, stage: 'candidate', actor: selection.actor,
      repo: workspace, pr_number: number, head_sha: head, pr_url: pullUrl, pr_state: 'OPEN', merged: false, evidence: [artifact],
    };
    Object.assign(result.coding_pathway_verification, {
      actor: selection.actor, pr_url: pullUrl, head_sha: head, source_revision: poteto,
      evidence: [{ criterion: selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }],
    });
    row = { id, status: 'in_progress', task_type: 'codex_dev', claimed_by: selection.actor,
      payload: { mode: 'headless', current_run_id: developmentRun }, result,
    };
    row.result.independent_e2e = {
      schema_version: 'poteto-independent-e2e/v1', task_id: id, repo: workspace, pr: number, base, head,
      development_run_id: developmentRun, development_actor: selection.actor,
      qa_run_id: qaRun, qa_actor: 'codex:independent-qa', playbook: selection.playbook,
      source_revision: selection.source_revision, verdict: 'PASS',
      codex: {
        base: { thread_id: '375ca88b-7d28-4897-ac7d-0bb743f33167', events_sha256: '4'.repeat(64), verdict: 'FAIL' },
        head: { thread_id: '0d3a4f59-2921-4ac3-a7ff-4657c542589f', events_sha256: '5'.repeat(64), verdict: 'PASS' },
      },
      evidence: [{
        criterion: selection.acceptance[0], input_sha256: '1'.repeat(64),
        base: { observation: 'exit=1', sha256: '2'.repeat(64) },
        head: { observation: 'exit=0', sha256: '3'.repeat(64) },
      }],
    };
    query.mockReset().mockResolvedValue({ rows: [row] });
    fetchGithub.mockReset().mockImplementation(async url => Response.json(String(url).endsWith('/git/ref/heads/main') ? {
      ref: 'refs/heads/main', object: { type: 'commit', sha: base },
    } : {
      number, html_url: pullUrl, state: 'open', draft: false, merged: false,
      head: { sha: head, ref: 'cp-workspace', repo: { full_name: workspace } },
      base: { sha: base, ref: 'main', repo: { full_name: workspace, default_branch: 'main' } },
    }));
    vi.stubEnv('GITHUB_TOKEN', githubToken);
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
    vi.stubGlobal('fetch', fetchGithub);
    app = express();
    registerTaskInspectionRoutes(app, { receiptPool: { query } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('只从 Shipping 原候选读取独立报告，不要求额外凭据', async () => {
    delete row.result.independent_e2e;
    delete row.result.coding_pathway_verification;
    Object.assign(row.payload, { branch: 'cp-workspace', base_sha: base, repo: 'zenithjoy-workspace' });
    Object.assign(row.result.ship_candidate, {
      current_run_id: developmentRun, facts: ['已独立验证'], dod_evidence: { '原用例通过': artifact.sha256 },
      evidence: [{ ...artifact, command: 'node --test', verifier: 'reviewer', result: 'PASS', head_sha: head }],
    });
    const read = () => request(app).get(endpoint).query({ pr: number, head, base });
    expect((await read().expect(200)).body).toMatchObject({ head, base, verifier: 'reviewer' });
    row.result.ship_candidate.evidence[0].result = 'FAIL';
    await read().expect(409);
  });

  it('在任务只读入口核验同一真实 PR 和独立证据，只返回合并所需身份', async () => {
    const reply = await request(app).get(endpoint).query({ pr: number, head, base }).expect(200);
    expect(reply.body).toEqual({ task_id: id, repo: workspace, pr: number, head, base, verdict: 'PASS', qa_run_id: qaRun });
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(query.mock.calls.map(([, values]) => values)).toEqual([[id]]);
    expect(fetchGithub).toHaveBeenCalledWith(new URL(`https://api.github.com/repos/${workspace}/pulls/${number}`), expect.any(Object));
  });

  it.each(['没有证据', '开发者自验', '目标仓漂移', '提交已更新', '基线已更新'])('拒绝%s', async reason => {
    switch (reason) {
      case '没有证据': delete row.result.independent_e2e; break;
      case '开发者自验': row.result.independent_e2e.qa_actor = row.claimed_by; break;
      case '目标仓漂移': row.result.ship_candidate.repo = repo; break;
      case '提交已更新': row.result.ship_candidate.head_sha = 'e'.repeat(40); break;
      case '基线已更新': {
        const pull = await (await fetchGithub()).json();
        pull.base.sha = 'e'.repeat(40);
        fetchGithub.mockResolvedValueOnce(Response.json(pull));
        break;
      }
    }
    await request(app).get(endpoint).query({ pr: number, head, base }).expect(409);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('拒绝无效输入，不查询任务，身份有效的未知任务返回 404', async () => {
    await request(app).get(endpoint).query({ pr: number, head, base: 'main' }).expect(400);
    expect(query).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ rows: [] });
    await request(app).get(endpoint).query({ pr: number, head, base }).expect(404);
    expect(fetchGithub).not.toHaveBeenCalled();
  });

  it('GitHub PR 仍回旧 base 时按主干真实引用拒绝过期证据', async () => {
    const oldPull = await (await fetchGithub()).json();
    fetchGithub.mockReset().mockResolvedValueOnce(Response.json(oldPull)).mockResolvedValueOnce(Response.json({
      ref: 'refs/heads/main', object: { type: 'commit', sha: 'e'.repeat(40) },
    }));
    await request(app).get(endpoint).query({ pr: number, head, base }).expect(409);
    expect(fetchGithub).toHaveBeenLastCalledWith(new URL(`https://api.github.com/repos/${workspace}/git/ref/heads/main`), expect.any(Object));
  });

  it('GitHub 权威读取失败时只返回无法核验', async () => {
    fetchGithub.mockRejectedValueOnce(new Error('authority unavailable'));
    await request(app).get(endpoint).query({ pr: number, head, base }).expect(503, {
      code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE',
    });
  });
});
