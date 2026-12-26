import express from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import { codingReceipt, codingStageReceipt, frozenShippingTask } from './helpers/coding-pathway-receipt.js';

const query = vi.fn();
vi.mock('../../db.js', async () => ({
  default: (await import('./helpers/task-mutation-pool.js')).taskMutationFixturePool((...args) => query(...args)),
}));

const app = express();
const id = 'play-registration';
const old = codingReceipt(id).coding_pathway_selection;
const valid = { ...old, source_revision: investigationRevision };

beforeAll(async () => {
  app.use(express.json());
  app.use('/api/brain', (await import('../tasks.js')).default);
});

describe.each(['dev', 'codex_dev'])('首次登记 P-Stack 剧本 %s', task_type => {
  beforeEach(() => query.mockReset());

  async function register(selection, existing, claimed_by = old.actor) {
    const result = existing ? { coding_pathway_selection: existing } : {};
    const task = { id, task_type, status: 'in_progress', claimed_by, result, payload: { current_run_id: 'run-7' } };
    query.mockResolvedValueOnce({ rows: [task] }).mockResolvedValueOnce({ rows: [{ status: task.status }] });
    return request(app).patch('/api/brain/tasks/' + id).send({ result: { coding_pathway_selection: selection } });
  }

  it.each([
    ['运行编号代替领取者', 'brain-tick-7', 'codex:run-7'],
    ['其他领取者', 'brain-tick-7', 'brain-tick-8'],
    ['身份含额外空格', 'brain-tick-7', 'brain-tick-7 '],
    ['未领取', null, 'brain-tick-7'],
  ])('首次登记拒绝%s，仍可由真实领取者登记', async (_, owner, actor) => {
    const response = await register({ ...valid, actor }, undefined, owner);
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('CODING_PATHWAY_ACTOR_MISMATCH');
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE tasks'))).toBe(false);
    query.mockReset();
    expect((await register({ ...valid, actor: 'brain-tick-7' }, undefined, 'brain-tick-7')).status).toBe(200);
  });

  it.each([
    ['未固定的版本', old],
    ['不存在的剧本', { ...valid, playbook: 'absent-play-probe' }],
    ['辅助技能', { ...valid, playbook: 'sharpen' }],
  ])('拒绝%s且不写入', async (_, selection) => {
    const response = await register(selection);
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE tasks'))).toBe(false);
  });

  it.each(['bug-fix', 'feature', 'perf-issue', 'figure-it-out'])('允许原稿 %s', async playbook => {
    const selection = { ...valid, playbook };
    expect((await register(selection)).status).toBe(200);
    const update = query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'));
    expect(update[1]).toContain(JSON.stringify({ coding_pathway_selection: selection }));
  });

  it('旧版任务可以同值重送，不能替换已冻结的选择', async () => {
    expect((await register(old, old)).status).toBe(200);
    expect((await register(valid, old)).body.code).toBe('CODING_PATHWAY_SELECTION_IMMUTABLE');
  });
});

it('原单 PATCH 只能给已有复验报告追加关联，拒绝随请求补造报告', async () => {
  const { ship_candidate: candidate } = codingStageReceipt(id);
  const { head_sha, actor } = candidate;
  const original = { ...candidate.evidence[0], command: 'node --test', result: '通过' };
  const criterion = valid.acceptance[0];
  const report = { path: '/tmp/verification', command: 'node --test', result: 'PASS', sha256: 'f'.repeat(64),
    verifier: 'independent', head_sha, base_sha: 'd'.repeat(40) };
  candidate.evidence = [original];
  candidate.dod_evidence = { [criterion]: original.sha256 };
  const task = { id, task_type: 'dev', status: 'in_progress', claimed_by: actor, executor_kind: 'headed-session',
    payload: { repo: 'cecelia', work_kind: 'coding_mutation', headed_manual: 'true', base_sha: 'b'.repeat(40),
      routing_receipt_id: 'cd59158c-95fe-4fcf-aa37-9ef4edb7bb46' },
    result: { coding_pathway_selection: valid, ship_candidate: candidate } };
  const result = { ship_candidate: { ...candidate, evidence: [original, report], dod_report_link: {
    criterion, original_sha256: original.sha256, report_sha256: report.sha256,
    verifier: report.verifier, head_sha, base_sha: report.base_sha } } };
  async function append() {
    query.mockReset().mockResolvedValueOnce({ rows: [task] }).mockResolvedValueOnce({ rows: [task] });
    return request(app).patch('/api/brain/tasks/' + id).send({ result });
  }
  expect((await append()).status).toBe(422);
  expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE tasks'))).toBe(false);
  candidate.evidence.push(report);
  expect((await append()).status).toBe(200);
  expect(query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'))[1]).toContain(JSON.stringify(result));
});

it.each(['zenithjoy-skills', 'zenithjoy-workspace'])('%s 只能按原顺序追加已冻结报告的关联', async repo => {
  const {task, links, candidate} = frozenShippingTask(id, repo);
  const first = {...candidate, dod_report_links: links.slice(0, 1)};
  const both = {...candidate, dod_report_links: links};
  async function append(ship_candidate) {
    query.mockReset().mockResolvedValueOnce({rows:[task]}).mockResolvedValueOnce({rows:[task]});
    return request(app).patch('/api/brain/tasks/' + id).send({result:{ship_candidate}});
  }
  expect((await append({...first, evidence:[...candidate.evidence, candidate.evidence[0]]})).status).toBe(422);
  expect((await append(first)).status).toBe(200);
  task.result.ship_candidate = first;
  expect((await append(both)).status).toBe(200);
  task.result.ship_candidate = both;
  expect((await append(both)).status).toBe(200);
  for (const invalid of [first, candidate, {...both, dod_report_links:[...links].reverse()},
    {...both, dod_report_link:links[0]}, {...both, facts:['替换事实']}]) {
    expect((await append(invalid)).body.code).toBe('SHIP_EVIDENCE_IMMUTABLE');
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE tasks'))).toBe(false);
  }
});
