import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { readMachineResult } from '../director-machine-read.js';
import { readPrivateResult } from '../../../../mcp-readonly/src/director-management.js';

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const task_id = randomUUID();
  const project_id = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
  const area_id = 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358';
  const head_sha = 'a'.repeat(40);
  const merge_sha = 'b'.repeat(40);
  const repo = 'perfectuser21/cecelia';
  const pr_number = 43;
  const pr_url = 'https://github.com/' + repo + '/pull/' + pr_number;
  const identity = { schema_version: 1, task_id, actor: 'codex', repo, head_sha, pr_url, pr_number };
  const pr = { state: 'MERGED', url: pr_url, headRefOid: head_sha, mergeCommit: { oid: merge_sha },
    mergedAt: '2025-01-01T00:00:00Z' };
  const row = {
    id: task_id, project_id, area_id, status: 'in_progress', title: '机器验收', task_type: 'codex_dev',
    result: { ship_candidate: { ...identity, stage: 'candidate', pr_state: 'OPEN', merged: false } },
    payload: { director_request: true, director_request_id: randomUUID() },
    director_merge: { head_sha, merge_sha, pr_number },
  };
  const task = structuredClone(row);
  const options = { version: 'd'.repeat(40), invocation: 'a'.repeat(32), completion: {
    ship_terminal: { ...identity, pr_state: 'MERGED', merge_sha, pending_criteria: [] },
    handoff: { task_id, verdict: 'PASS' },
  } };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const base = 'http://127.0.0.1:5221/api/brain/';
    if (url === base + 'projects/' + project_id) return Response.json({ id: project_id, area_id });
    if (url === base + 'tasks/' + task_id + '?director_project=' + project_id) return Response.json(row);
    throw new Error('意外访问');
  }));
  const wire = vi.fn(async (_, payload) =>
    readPrivateResult(payload, { DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: area_id }));
  const deps = { env: { ENV_REGION: 'us', GIT_SHA: 'c'.repeat(40) },
    changed: () => false, call: wire, uid: process.getuid() || 1001 };
  return { run: () => readMachineResult(task, pr, options, deps), row, options, deps, wire, pr };
}

it('独立进程消费正式 MCP 工具完整输出并确认，机器读取不标记用户已读', async () => {
  const { run, row, wire } = fixture();
  const ack = await run();
  expect(ack.consumer_pid).not.toBe(process.pid);
  expect(ack.consumer_uid).toBe(process.getuid() || 1001);
  expect(ack).toMatchObject({ mode: 'machine_consumer', user_read: false, task_id: row.id,
    result_sha256: createHash('sha256').update(await wire.mock.results[0].value).digest('hex') });
  expect(wire).toHaveBeenCalledOnce();
  expect(JSON.parse(await wire.mock.results[0].value).result.missing).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(row.result).not.toHaveProperty('ship_terminal');
});

it('同一合并终态补齐待验项后可读取，已存终态的身份不得变化', async () => {
  const { run, row, options } = fixture();
  row.result.ship_terminal = { ...options.completion.ship_terminal, pending_criteria: ['发布'] };
  await expect(run()).resolves.toMatchObject({ mode: 'machine_consumer', user_read: false });
  row.result.ship_terminal.actor = 'other';
  await expect(run()).rejects.toThrow();
});

it.each([
  ['已存结果冲突', f => { f.row.result.handoff = { task_id: f.row.id, verdict: 'FAIL' }; }],
  ['消费拒绝单方声明', f => { f.deps.call = async () => '{"user_read":false,"mode":"machine_consumer"}'; }],
  ['未合并', f => { f.pr.state = 'OPEN'; }],
  ['待验', f => { f.options.completion.ship_terminal.pending_criteria.push('发布'); }],
  ['已撤权', f => { f.row.payload.director_read_policy = 'original_workspace'; }],
  ['版本漂移', f => { f.deps.changed = () => true; }],
  ['服务结果缺项', f => { delete f.row.director_merge; }],
  ['任务内容漂移', f => { f.row.title = '另一任务'; }],
  ['合并版本漂移', f => { f.row.director_merge.merge_sha = 'e'.repeat(40); }],
  ['无交接', f => { delete f.options.completion.handoff; }],
  ['进程身份不符', f => { f.deps.uid += 1; }],
  ['正式工具响应缺项', f => { f.deps.call = async (...args) => {
    const value = JSON.parse(await f.wire(...args));
    delete value.result.handoff;
    return JSON.stringify(value);
  }; }],
  ['消费失败', f => { f.deps.call = async () => { throw new Error('不可达'); }; }],
])('拒绝%s', async (_, mutate) => {
  const f = fixture();
  mutate(f);
  await expect(f.run()).rejects.toThrow();
});
