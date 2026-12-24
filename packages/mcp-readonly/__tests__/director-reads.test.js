import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { readTools } from '../src/director-reads.js';

const areaId = randomUUID();
const project_id = randomUUID();
const task_id = randomUUID();
const ref = { project_id, task_id };
const row = { id: task_id, area_id: areaId, project_id, status: 'completed', title: '任务', payload: '机密' };
function fixture() {
  const task = vi.fn().mockResolvedValue(row);
  const project = vi.fn();
  const get = vi.fn();
  const tools = readTools({ areaId, project, get, task });
  async function call(name, args) {
    const tool = tools[name];
    return tool.run(tool.inputSchema.parse(args));
  }
  return { get, project, task, call };
}

it('按项目授权后分页，不泄漏负载或其他部门记录', async () => {
  const { call, project, get } = fixture();
  get.mockResolvedValueOnce([row, row]);
  const page = await call('list_tasks', { project_id, limit: 1, offset: 1 });
  expect(project).toHaveBeenCalledWith(project_id);
  expect(get).toHaveBeenCalledWith(`tasks?project_id=${project_id}&limit=2&offset=1`);
  expect(page.next_offset).toBe(2);
  expect(page.items).toHaveLength(1);
  expect(JSON.stringify(page)).not.toContain('机密');
  get.mockResolvedValueOnce([{ ...row, area_id: randomUUID() }]);
  await expect(call('list_tasks', { project_id })).rejects.toThrow();
});

it('拒绝非法参数、越权项目、未验证的任务，拒绝后不请求下游', async () => {
  const { call, get, task, project } = fixture();
  await expect(call('get_task_dependencies', { ...ref, task_id: '../other' })).rejects.toThrow();
  await expect(call('get_worker_status', { limit: 500 })).rejects.toThrow();
  await expect(call('list_tasks', { project_id, area_id: areaId })).rejects.toThrow();
  project.mockRejectedValueOnce(new Error('越权'));
  await expect(call('list_tasks', { project_id })).rejects.toThrow();
  task.mockResolvedValueOnce({ ...row, project_id: randomUUID() });
  await expect(call('list_pending_decisions', ref)).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
});

it('只返回已核验同项目的依赖，拒绝混淆根任务', async () => {
  const { call, task, get } = fixture();
  const first = randomUUID(), second = randomUUID();
  get.mockResolvedValue({ task_id, blocked_by: [{ id: first }], blocks: [{ id: second, title: '机密' }] });
  task.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...row, id: first })
    .mockResolvedValueOnce({ ...row, id: second, project_id: randomUUID() });
  const data = await call('get_task_dependencies', ref);
  expect(data.items).toEqual([{ id: first, direction: 'blocked_by', title: row.title, status: row.status }]);
  expect(data.unverified_count).toBe(1);
  expect(JSON.stringify(data)).not.toContain(second);
  get.mockResolvedValueOnce({ task_id: second, blocked_by: [], blocks: [] });
  await expect(call('get_task_dependencies', ref)).rejects.toThrow();
});

it('仅交付结果摘要与交接结论且核对归属', async () => {
  const { call, task } = fixture();
  const handoff = { task_id, verdict: 'pass', next_steps: [{ kind: 'resume_headed', payload: '机密' }] };
  task.mockResolvedValueOnce({ ...row, result: { handoff, summary: '完成', logs: '机密' } });
  const data = await call('get_task_result', ref);
  expect(data.result.handoff.next_steps).toEqual([{ kind: 'resume_headed' }]);
  expect(data.result.summary).toBe('完成');
  expect(JSON.stringify(data)).not.toContain('机密');
  task.mockResolvedValueOnce({ ...row, result: { handoff: { task_id: randomUUID() } } });
  await expect(call('get_task_result', ref)).rejects.toThrow();
});

it('过滤其他任务、部门和非负责人审批，只公开问题字段', async () => {
  const { call, get } = fixture();
  const action = { id: randomUUID(), status: 'pending_approval', action_type: 'owner_decision',
    context: { task_id, question: '继续？', private: '机密' }, comments: '机密' };
  get.mockResolvedValueOnce({ success: true, actions: [
    action, { ...action, context: { task_id: randomUUID() } },
    { ...action, context: { task_id, area_id: randomUUID() } }, { ...action, action_type: 'other' },
  ] });
  const data = await call('list_pending_decisions', ref);
  expect(data.items).toEqual([{ id: action.id, context: { question: '继续？' } }]);
});

it('共享执行机状态排除网络和内部信息', async () => {
  const { get, call } = fixture();
  get.mockResolvedValue({ servers: [{ id: 'worker', online: true, effectiveSlots: 1, metadata: '机密' }] });
  expect((await call('get_worker_status', {})).items).toEqual([{ id: 'worker', online: true, effectiveSlots: 1 }]);
});

it('保留文本和无类型的交接步骤，去掉其他字段', async () => {
  const { task, call } = fixture();
  task.mockResolvedValueOnce({ ...row, result: { handoff: {
    next_steps: ['复查', { title: '验收', payload: '不返回' }],
  } } });
  expect((await call('get_task_result', ref)).result.handoff.next_steps)
    .toEqual([{ title: '复查' }, { title: '验收' }]);
});

const candidate = {
  task_id, actor: 'interactive-dev-skill', repo: 'perfectuser21/cecelia',
  schema_version: 1, stage: 'candidate', pr_state: 'OPEN', merged: false,
  pr_number: 7424, pr_url: 'https://github.com/perfectuser21/cecelia/pull/7424',
  head_sha: 'a'.repeat(40), evidence: ['机密'],
};
const terminal = {
  ...candidate, pr_state: 'MERGED', merge_sha: 'b'.repeat(40), pending_criteria: [],
};

it('#7424 已完成状态仍展示候选并明确缺少终态和交接', async () => {
  const { task, call } = fixture();
  const started_at = '2026-12-24T08:00:00.000Z';
  task.mockResolvedValueOnce({ ...row, started_at, result: { ship_candidate: candidate } });
  const data = await call('get_task_result', ref);
  expect(data.task.started_at).toBe(started_at);
  expect(data.result.ship_candidate).toMatchObject({ pr_number: 7424, head_sha: candidate.head_sha });
  expect(data.result.missing).toEqual(expect.arrayContaining(['ship_terminal', 'handoff']));
  expect(JSON.stringify(data)).not.toContain('机密');
});

it('无执行摘要或候选时明确缺项', async () => {
  const { call } = fixture();
  expect((await call('get_task_result', ref)).result).toMatchObject({ missing: ['result'] });
});

it('同任务同候选才展示合并版本', async () => {
  const { task, call } = fixture();
  task.mockResolvedValueOnce({ ...row, result: { ship_candidate: candidate, ship_terminal: terminal } });
  const data = await call('get_task_result', ref);
  expect(data.result.ship_terminal.merge_sha).toBe(terminal.merge_sha);
  expect(JSON.stringify(data)).not.toContain('机密');
  for (const change of [{ task_id: randomUUID() }, { head_sha: 'c'.repeat(40) }, { pr_number: 7425 }]) {
    task.mockResolvedValueOnce({ ...row, result: { ship_candidate: candidate, ship_terminal: { ...terminal, ...change } } });
    await expect(call('get_task_result', ref)).rejects.toThrow();
  }
});

it.each([
  ['No log file associated with this task', 'no_log_file'],
  ['Log file not found on disk', 'log_file_missing'],
  ['机密', 'empty_page'],
])('空日志只返回可核实的原因 %s', async (message, reason) => {
  const { call, get } = fixture();
  get.mockResolvedValueOnce({ task_id, message, logs: [], log_file: '/private/机密' });
  const data = await call('get_task_logs', ref);
  expect(data.reason).toBe(reason);
  expect(JSON.stringify(data)).not.toContain('机密');
});

it('日志只公开行号，不转发任务原文和本机路径', async () => {
  const { call, get } = fixture();
  get.mockResolvedValueOnce({ task_id, logs: ['机密 /Users/operator/private password=secret'] });
  const data = await call('get_task_logs', { ...ref, offset: 3 });
  expect(data.logs).toEqual(['第 4 行（内容已隐藏）']);
});

it('项目任务回执只返回同项目同终态的可回读字段', async () => {
  const { call, task } = fixture();
  const receipt = { task_id, project_id, head_sha: candidate.head_sha, merge_sha: terminal.merge_sha,
    receipt_id: randomUUID(), delivered_at: '2026-12-24T09:30:00.000Z', channel: 'project_task' };
  const read = (change, ship_terminal = terminal) => {
    task.mockResolvedValueOnce({ ...row, result: { ship_candidate: candidate, ship_terminal,
      director_delivery: { ...receipt, ...change, private: '机密', read: true } } });
    return call('get_task_result', ref);
  };
  expect((await read({})).result.director_delivery).toEqual(receipt);
  const mode = 'authorized_automation';
  expect((await read({ mode })).result.director_delivery).toEqual({ ...receipt, mode });
  await expect(read({ mode: 'unknown' })).rejects.toThrow();
  for (const change of [{ task_id: randomUUID() }, { project_id: randomUUID() },
    { head_sha: 'c'.repeat(40) }, { merge_sha: 'd'.repeat(40) }, { channel: 'chat' },
    { delivered_at: null }, { receipt_id: 'invalid' }]) {
    await expect(read(change)).rejects.toThrow();
  }
  await expect(read({}, null)).rejects.toThrow();
});

it('工作流按同次运行读取验收凭证，不输出流程输入、原始错误或编码交付字段', async () => {
  const { call, task } = fixture();
  const run_id = randomUUID();
  const receipt = { run_id, status: 'completed', result_sha256: 'a'.repeat(64), verified_at: '2026-12-24T08:00:00Z' };
  const handoff = { task_id, verdict: 'PASS' };
  const workflow = { ...row, task_type: 'workflow_dispatch', result: {
    foundation_runner: { run_id, task_id, input: '机密' },
    foundation_reconciliation: { ...receipt, raw: '机密' },
    handoff: { ...handoff, next_steps: ['机密'] }, summary: '机密', ship_candidate: candidate,
  } };
  task.mockResolvedValueOnce(workflow);
  const response = await call('get_task_result', ref);
  expect(response.task.phase).toBe('completed');
  expect(response.result).toEqual({ foundation_reconciliation: receipt, handoff, missing: [] });
  expect(JSON.stringify(response)).not.toContain('机密');
  task.mockResolvedValueOnce({ ...workflow,
    result: { ...workflow.result, foundation_reconciliation: { ...receipt, run_id: randomUUID() } } });
  await expect(call('get_task_result', ref)).rejects.toThrow();
});

it('区分排队、执行、待复核、失败，仅展示明确的原因码和证据缺项', async () => {
  const { call, task } = fixture();
  const workflow = { ...row, task_type: 'workflow_dispatch', status: 'queued',
    payload: { director_request_id: randomUUID() } };
  task.mockResolvedValueOnce(workflow);
  const queued = await call('get_task_result', ref);
  expect(queued.task.phase).toBe('queued');
  expect(queued.result.missing).toEqual(['foundation_reconciliation', 'handoff']);
  task.mockResolvedValueOnce({ ...workflow, status: 'in_progress',
    result: { foundation_runner: { task_id, run_id: randomUUID(), run: { key: '机密' } } } });
  expect((await call('get_task_result', ref)).task.phase).toBe('running');
  task.mockResolvedValueOnce({ ...workflow, status: 'blocked', blocked_reason: 'foundation_needs_review',
    blocked_detail: { reason: 'foundation_workflow_verification_required', diagnostic: '机密' } });
  expect((await call('get_task_result', ref)).task.reason).toBe('foundation_workflow_verification_required');
  task.mockResolvedValueOnce({ ...workflow, status: 'failed', error_message: '机密' });
  const failed = await call('get_task_result', ref);
  expect(failed.task.reason).toBe('reason_unavailable');
  expect(JSON.stringify(failed)).not.toContain('机密');
});

it.each(['completed', 'failed', 'blocked'])('公共 Runner %s 沿用原摘要和交接，不要求 Foundation 凭证', async status => {
  const { call, task } = fixture();
  const summary = '公共Runner独立验收与中央记录读回已完成';
  task.mockResolvedValueOnce({ ...row, status, task_type: 'workflow_dispatch', result: {
    actor: 'common-runner', workflow_common_runner: { run_id: randomUUID() }, summary,
    evidence: [{ receipt: '机密' }], handoff: { summary: '保持原task/run身份完成归位', next_steps: [] },
  } });
  expect((await call('get_task_result', ref)).result).toEqual({ summary, handoff: { next_steps: [] } });
});

it('Foundation 执行前失败可回读未启动凭证，隐藏原始诊断', async () => {
  const { call, task } = fixture();
  const run_id = randomUUID();
  const proof = { run_id, status: 'failed', dbos_status: 'NOT_STARTED' };
  task.mockResolvedValueOnce({ ...row, status: 'failed', task_type: 'workflow_dispatch',
    payload: { commander_protocol: 'commander-foundation-v1' }, result: {
      foundation_runner: { task_id, run_id },
      foundation_reconciliation: { ...proof, reason_code: '机密' },
      handoff: { task_id, verdict: 'FAIL' },
    } });
  expect((await call('get_task_result', ref)).result).toEqual({
    foundation_reconciliation: proof, handoff: { task_id, verdict: 'FAIL' }, missing: [],
  });
});
