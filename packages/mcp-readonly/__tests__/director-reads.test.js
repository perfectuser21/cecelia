import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { managementTools } from '../src/director-management.js';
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

it('自动化拒绝保留直接调用的既有错误文本和分类代码', async () => {
  const { task, call } = fixture();
  const sha = 'a'.repeat(40);
  const merge = { head_sha: sha, merge_sha: sha, pr_number: 42 };
  const candidate = { schema_version: 1, stage: 'candidate', task_id, actor: 'owner',
    repo: 'perfectuser21/cecelia', pr_number: 42, pr_state: 'OPEN', merged: false,
    pr_url: 'https://github.com/perfectuser21/cecelia/pull/42', head_sha: sha };
  const base = { ...row, payload: {}, result: { ship_candidate: candidate },
    director_merge: { ...merge, automation_allowed: true } };
  for (const [item, automation, code] of [
    [{ ...base, payload: { director_request: true } }, merge, 'AUTOMATION_POLICY_RESTRICTED'],
    [{ ...base, director_merge: merge }, merge, 'AUTOMATION_NOT_AUTHORIZED'],
    [base, { ...merge, pr_number: 43 }, 'CANDIDATE_MISMATCH'],
  ]) {
    task.mockResolvedValueOnce(item);
    await expect(call('get_task_result', { ...ref, automation: { ...automation, director_sha: sha } }))
      .rejects.toMatchObject({ message: '无法按指定候选自动读取', code });
  }
});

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

it.each([
  ['execution_protocol_conflict', 'delivery_blocker', 'DIRECTOR_PR_REQUIRED_CONFLICT'],
  ['protocol_incompatible_no_pr', 'protocol_blocker', 'CODING_PATHWAY_VERIFICATION_INVALID'],
])('无 PR 沙箱与必需 PR 的协议冲突返回稳定脱敏诊断 %s', async (blocked_reason, key, code) => {
  const { call, task } = fixture();
  task.mockResolvedValueOnce({ ...row, status: 'blocked', blocked_reason, blocked_detail: {
    message: 'token=secret /private/operator/run.log',
  }, result: {
    [key]: { code, detail: 'password=secret /Users/operator/private', http_status: 422 },
    sandbox_acceptance: { verdict: 'PASS', artifact_ref: '/tmp/private-evidence.json' },
  } });
  const data = await call('get_task_result', ref);
  expect(data.task).toMatchObject({
    phase: 'blocked',
    reason: 'sandbox_without_pr_conflicts_with_required_pr_delivery',
    diagnostic: {
      stage: 'delivery_verification',
      next_step: 'align_delivery_contract',
      evidence_missing: [],
      requested_delivery: 'sandbox_without_pr',
      required_delivery: 'pr_delivery',
    },
  });
  expect(data.result).toEqual({ missing: ['result'] });
  expect(JSON.stringify(data)).not.toMatch(/secret|private|artifact|message|detail|http_status/);
});

it('未知阻塞不猜测并标记缺失的诊断来源', async () => {
  const { call, task } = fixture();
  task.mockResolvedValueOnce({ ...row, status: 'blocked', blocked_reason: 'private_runtime_reason',
    error_message: 'token=secret', result: { private_receipt: { reason: '机密' } } });
  const data = await call('get_task_result', ref);
  expect(data.task).toMatchObject({
    phase: 'blocked', reason: 'reason_unavailable', diagnostic: {
      stage: 'unknown',
      next_step: 'inspect_execution_evidence',
      evidence_missing: ['recognized_reason_code', 'recognized_result_receipt'],
    },
  });
  expect(JSON.stringify(data)).not.toMatch(/private_runtime_reason|secret|机密/);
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
  const machine = { ...receipt, mode: 'machine_consumer', user_read: false, pr_number: candidate.pr_number,
    result_sha256: 'd'.repeat(64), director_sha: 'a'.repeat(40) };
  const readMachine = change => {
    task.mockResolvedValueOnce({ ...row, result: { ship_candidate: candidate, ship_terminal: terminal,
      handoff: { task_id, verdict: 'PASS' }, director_delivery: { ...machine, consumer_pid: 123, ...change } } });
    return call('get_task_result', ref);
  };
  expect((await readMachine({})).result.director_delivery).toEqual(machine);
  for (const change of [{ user_read: true }, { pr_number: candidate.pr_number + 1 }, { result_sha256: '' }]) {
    await expect(readMachine(change)).rejects.toThrow();
  }
  await expect(read(machine)).rejects.toThrow();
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

describe('电商单项目只读授权', () => {
  const project_id = '00f5e5fa-dd4f-4cf9-8fc3-4cb5c648ca4a';
  const area_id = '0f6a005f-6e00-4a99-aadb-15b1f31e832f';
  const task_id = randomUUID();
  const ref = { project_id, task_id };
  const name = '电商经营 · 内部核验与沙箱试制';
  const local = { id: randomUUID(), area_id: randomUUID(), name, status: 'active' };
  const project = { id: project_id, area_id, name, status: 'active', brief: { goal: '私密' },
    notion_props: { notion_id: randomUUID() }, coding_goal_submission: { allowed: true } };
  const handoff = { task_id, verdict: 'PASS' };
  const task = { id: task_id, project_id, area_id: null, title: '任务', status: 'completed',
    payload: '私密', result: { summary: '私密', script: '私密', handoff: { ...handoff, done: '私密' } } };

  afterEach(() => vi.unstubAllGlobals());

  function fixture({ parent = project, row = task, archived = false, env = {} } = {}) {
    const tools = managementTools({
      DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: local.area_id, DIRECTOR_COMMERCE_READ: '1', ...env,
      DIRECTOR_INTAKE_WRITE: '1', CECELIA_INTERNAL_TOKEN: 'fixture', DIRECTOR_QUEUE_CODEX: '1',
      DIRECTOR_CODEX_PROJECT_ID: local.id, DIRECTOR_CODEX_MAP_NODE: 'F1',
    });
    vi.stubGlobal('fetch', vi.fn(async url => {
      const { pathname, searchParams } = new URL(url);
      switch (pathname.slice('/api/brain/'.length)) {
        case 'tasks/areas/' + area_id: return Response.json({ id: area_id, archived });
        case 'projects': return Response.json(searchParams.get('area_id') === local.area_id ? [local] : []);
        case 'projects/' + project_id: return Response.json(parent);
        case 'projects/' + local.id: return Response.json(local);
        case 'tasks': return Response.json(searchParams.get('project_id') === project_id ? [row] : []);
        case 'tasks/' + task_id: return Response.json(row);
        case 'workflow-foundation/director/requests': return Response.json({ outcome: 'queued', reason: 'submitted', task_id });
        default: return new Response(null, { status: 404 });
      }
    }));
    return async (key, args = {}) => {
      const tool = tools[key];
      return tool.run(tool.inputSchema.parse(args));
    };
  }

  it('合并同名授权项目后计数分页，完整名称精确匹配', async () => {
    const call = fixture();
    const first = await call('list_projects', { name, limit: 1 });
    const second = await call('list_projects', { name, limit: 1, offset: 1 });
    expect(first).toMatchObject({ total: 2, next_offset: 1, projects: [local] });
    expect(second).toEqual({ total: 2, next_offset: null, projects: [{ id: project_id, area_id, name, status: 'active' }] });
    expect(await call('list_projects', { name: '电商经营' })).toEqual({ total: 0, next_offset: null, projects: [] });
  });

  it('仅返回项目和任务头、归属一致的交接结论，部门为空时沿用项目归属', async () => {
    const call = fixture();
    const detail = await call('get_project', { project_id });
    expect(detail).toMatchObject({ id: project_id, area_id, name, status: 'active' });
    expect(detail.notion_id).toBeFalsy();
    expect(detail.coding_goal_submission?.allowed).not.toBe(true);
    const list = await call('list_tasks', { project_id });
    expect(list).toMatchObject({ items: [{ id: task_id, project_id, title: task.title }], next_offset: null });
    const result = await call('get_task_result', ref);
    expect(result.task).toMatchObject({ id: task_id, project_id, status: 'completed' });
    expect(result.result).toEqual({ handoff });
    expect(JSON.stringify([detail, list, result])).not.toContain('私密');
  });

  it('归档部门不得追加读取，仍可列出原部门项目', async () => {
    const call = fixture({ archived: true });
    expect((await call('list_projects')).projects).toEqual([local]);
    await expect(call('get_project', { project_id })).rejects.toThrow();
  });

  it('未交接时仅返回缺项，拒绝其他任务的交接', async () => {
    const call = fixture({ row: { ...task, area_id, result: { summary: '私密' } } });
    const answer = await call('get_task_result', ref);
    expect(answer.result).toEqual({ missing: expect.any(Array) });
    expect(answer.result.missing.length).toBeGreaterThan(0);
    const wrong = fixture({ row: { ...task, result: { handoff: { ...handoff, task_id: randomUUID() } } } });
    await expect(wrong('get_task_result', ref)).rejects.toThrow();
  });

  it.each([undefined, '', '0', 'true', '1 '])('无效开关 %j 不扩大原授权', async enabled => {
    const call = fixture({ env: { DIRECTOR_COMMERCE_READ: enabled } });
    expect(await call('list_projects')).toEqual({ projects: [local], total: 1, next_offset: null });
    await expect(call('get_project', { project_id })).rejects.toThrow();
  });

  it.each([{ id: randomUUID() }, { area_id: randomUUID() }, { status: 'paused' }])(
    '项目不匹配或非活跃时拒绝所有单项读取 %j', async patch => {
      const call = fixture({ parent: { ...project, ...patch } });
      await expect(call('get_project', { project_id })).rejects.toThrow();
      await expect(call('list_tasks', { project_id })).rejects.toThrow();
      await expect(call('get_task_result', ref)).rejects.toThrow();
    });

  it.each([{ area_id: local.area_id }, { project_id: local.id }])('拒绝不属于授权范围的任务 %j', async patch => {
    const call = fixture({ row: { ...task, ...patch } });
    await expect(call('list_tasks', { project_id })).rejects.toThrow();
    await expect(call('get_task_result', ref)).rejects.toThrow();
  });

  it('拒绝其他项目、额外工具和自动投递', async () => {
    const call = fixture();
    await expect(call('get_project', { project_id: randomUUID() })).rejects.toThrow();
    await expect(call('list_project_workflows', { project_id })).rejects.toThrow();
    for (const tool of ['get_task_logs', 'get_task_dependencies', 'list_pending_decisions']) {
      await expect(call(tool, ref)).rejects.toThrow();
    }
    const sha = 'a'.repeat(40);
    const automation = { pr_number: 1, head_sha: sha, merge_sha: sha, director_sha: sha };
    await expect(call('get_task_result', { ...ref, automation })).rejects.toThrow();
    expect(fetch.mock.calls.every(([url]) => !/logs|dependencies|pending-actions|catalog/.test(url))).toBe(true);
  });

  it('已有派工开关时电商不得派工或写入，原部门仍能提交', async () => {
    const call = fixture();
    const goal = { request_id: randomUUID(), kind: 'coding', title: '测试', goal: '测试', confirm: 'QUEUE_AND_EXECUTE' };
    await expect(call('enqueue_codex_task', { project_id, title: goal.title, description: goal.goal,
      confirm: goal.confirm })).rejects.toThrow();
    for (const id of [project_id, project_id.toUpperCase()]) {
      await expect(call('submit_project_goal', { ...goal, project_id: id })).rejects.toThrow();
    }
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    expect(await call('submit_project_goal', { ...goal, project_id: local.id })).toMatchObject({ outcome: 'queued', task_id });
  });
});

it('可信受管退出公开固定原因与下一步，不透露回执和私有字段', async () => {
  const {task, call}=fixture();
  task.mockResolvedValueOnce({...row,status:'blocked',task_type:'codex_dev',blocked_reason:'managed_coding_worker_exited',
    managed_coding_exit:{state:'verified_exited',secret:'机密'},payload:{current_run_id:randomUUID(),secret:'机密'}});
  const data=await call('get_task_result',ref);
  expect(data.task).toMatchObject({phase:'blocked',reason:'managed_coding_worker_exited',
    diagnostic:{stage:'worker_execution',next_step:'review_execution_evidence'}});
  expect(JSON.stringify(data)).not.toContain('机密');
});

it.each([
  {managed_coding_exit:undefined}, {managed_coding_exit:{state:'unconfirmed'}},
  {managed_coding_exit:{state:'verified_exited'},blocked_reason:'other'},
  {managed_coding_exit:{state:'verified_exited'},task_type:'research'},
])('未核实或不匹配的退出状态保持隐藏 %j',async patch=>{
  const {task,call}=fixture();
  task.mockResolvedValueOnce({...row,status:'blocked',task_type:'codex_dev',blocked_reason:'managed_coding_worker_exited',...patch});
  expect((await call('get_task_result',ref)).task.reason).toBe('reason_unavailable');
});

it.each([
  [false, 1, null, 'candidate_missing', 'verify_candidate_registration', ['ship_candidate']],
  [true, 143, 'SIGTERM', 'candidate_review_required', 'review_execution_evidence', []],
])('已核实退出仅公开安全字段并按候选登记状态 %s 指引恢复', async (
  candidate_registered, exit_code, signal, recovery, next_step, evidence_missing,
) => {
  const { task, call } = fixture();
  task.mockResolvedValueOnce({ ...row, status: 'blocked', task_type: 'codex_dev',
    blocked_reason: 'managed_coding_worker_exited',
    managed_coding_exit: { state: 'verified_exited', exit_code, signal, candidate_registered, stderr: '机密' } });
  const data = await call('get_task_result', ref);
  expect(data.task.diagnostic).toEqual({
    stage: 'worker_execution', exit_code, signal, recovery, next_step, evidence_missing,
  });
  expect(JSON.stringify(data)).not.toContain('机密');
});

it.each([
  [false, 'not_frozen', 'not_frozen'], [false, 'frozen_f1', 'frozen_f1'], [false, 'unavailable', 'unavailable'],
  [true, 'frozen_f1', undefined], [false, '机密', undefined],
])('仅在缺候选时投影固定范围预检值 %s %s', async (candidate_registered, pr_resume_scope, expected) => {
  const { task, call } = fixture();
  task.mockResolvedValueOnce({ ...row, status: 'blocked', task_type: 'codex_dev',
    blocked_reason: 'managed_coding_worker_exited',
    managed_coding_exit: { state: 'verified_exited', exit_code: 1, signal: null, candidate_registered, pr_resume_scope } });
  const { diagnostic } = (await call('get_task_result', ref)).task;
  expect(diagnostic.exit_code).toBe(1);
  expect(diagnostic.pr_resume_scope).toBe(expected);
});

it.each([{ exit_code: 0 }, { exit_code: '1' }, { signal: 'SIGSECRET' }, { candidate_registered: 'false' }])(
  '退出字段异常时保持旧版诊断 %j', async patch => {
    const { task, call } = fixture();
    task.mockResolvedValueOnce({ ...row, status: 'blocked', task_type: 'codex_dev',
      blocked_reason: 'managed_coding_worker_exited',
      managed_coding_exit: { state: 'verified_exited', exit_code: 1, signal: null, candidate_registered: false, ...patch } });
    expect((await call('get_task_result', ref)).task.diagnostic).toEqual({
      stage: 'worker_execution', next_step: 'review_execution_evidence', evidence_missing: [],
    });
  },
);
