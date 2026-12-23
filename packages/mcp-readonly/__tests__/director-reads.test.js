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
