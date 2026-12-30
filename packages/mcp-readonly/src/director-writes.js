import { z } from 'zod';
import { intakeEnabled, intakeReason } from './director-projects.js';

const uuid = z.string().uuid();
const label = z.string().trim().min(1).max(160);
const authorized = '仅在已有授权范围内执行，调用方按协议填写 confirm。超出授权或需要审批时先取得批准。';
const repo = 'https://github.com/perfectuser21/cecelia';
const routingTypes = new Set(['value_stream', 'capability', 'crosscut', 'prerequisite', 'backbone', 'feature']);

export function writeTools({ areaId, get, post, patch, project, task }, env) {
  const tools = {};
  async function checkArea() {
    const area = await get('tasks/areas/' + areaId);
    if (area.id !== areaId || area.archived !== false) throw new Error('部门未启用');
  }
  const active = new Set();
  // 仅在单实例内拒绝并发同名请求。超时后由调用者先回查，禁止自动补发。
  async function once(key, action) {
    if (active.has(key)) throw new Error('已有同名请求正在处理');
    active.add(key);
    try { return await action(); } finally { active.delete(key); }
  }

  if (intakeEnabled(env)) {
    tools.submit_project_goal = {
      write: true,
      description: '按项目授权提交目标。workflow 须从目录选择，只有明确的编程需求用 coding，可指定同项目依赖、编程任务类型、模型与推理强度。模型和强度分别以本次指定值为准，省略的字段按服务端任务类型映射选择。无映射时，所有编程类型（含 review）默认使用 gpt-6.1-terra 和 medium。Astra 和 Fast 仅按逐单明确授权启用，可分别指定。service_tier 仅接受 fast，与推理强度独立，省略则不加速。规划用 planning，目标不明用 clarify。每次授权使用唯一 request_id。queued 仅表示入队，结果未知时用 find_project_request 查询，禁止重发。',
      inputSchema: z.strictObject({
        project_id: uuid, request_id: uuid, title: label, goal: z.string().trim().min(1).max(2000),
        kind: z.enum(['workflow', 'coding', 'planning', 'clarify']),
        workflow_id: uuid.optional(), depends_on: uuid.array().max(10).optional(),
        model: z.enum(['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra']).optional(), reasoning_effort: z.enum(['medium', 'high', 'xhigh']).optional(),
        service_tier: z.literal('fast').optional(),
        coding_task_type: z.enum(['general', 'feature', 'bug_fix', 'refactor', 'test', 'review', 'ci_followup']).optional(),
        confirm: z.literal('QUEUE_AND_EXECUTE'),
      }).refine(args => (args.kind === 'workflow') === (args.workflow_id !== undefined)
        && (args.kind === 'coding' || (args.depends_on === undefined && args.service_tier === undefined && args.model === undefined && args.reasoning_effort === undefined && args.coding_task_type === undefined))),
      async run({ confirm, ...request }) {
        const reply = await post('workflow-foundation/director/requests', { ...request, area_id: areaId });
        const outcome = z.object({
          outcome: z.enum(['queued', 'duplicate', 'unavailable', 'clarify']),
          reason: intakeReason, task_id: uuid.optional(),
        }).refine(r => ['queued', 'duplicate'].includes(r.outcome) === Boolean(r.task_id)).parse(reply);
        return { request_id: request.request_id, ...outcome };
      },
    };
  }

  if (env.DIRECTOR_CREATE_PROJECT === '1') {
    tools.create_project = {
      write: true,
      destructiveHint: false,
      description: '在指定授权部门新建规划中项目。同名时返回原记录，不创建任务。' + authorized,
      inputSchema: z.strictObject({ area_id: uuid, name: label, confirm: z.literal('CREATE_PROJECT') }),
      run: ({ area_id, name }) => once('project:' + name, async () => {
        if (area_id !== areaId) throw new Error('未授权部门');
        await checkArea();
        const rows = await get('projects?area_id=' + areaId);
        const matches = rows.filter(p => p.area_id === areaId && p.name.trim() === name);
        if (matches.length > 1) throw new Error('项目重名');
        const entry = matches[0] ?? await post('projects', { area_id, name, status: 'planning', ai_tier: '知情' });
        const row = await project(entry.id);
        if (row.name.trim() !== name) throw new Error('项目回读不符');
        return { id: row.id, name, area_id, created: !matches.length, status: row.status };
      }),
    };
  }

  if (env.DIRECTOR_QUEUE_CODEX === '1') {
    const allowedProject = uuid.parse(env.DIRECTOR_CODEX_PROJECT_ID);
    const nodeKey = z.string().trim().min(1).max(256).parse(env.DIRECTOR_CODEX_MAP_NODE);
    tools.enqueue_codex_task = {
      write: true,
      description: '向已批准的 Cecelia 项目创建开发任务并入队，可能立即执行。仅在用户明确授权派工后调用。严禁自动重试。',
      inputSchema: z.strictObject({
        project_id: uuid, title: label, description: z.string().trim().min(1).max(4000),
        depends_on: z.array(uuid).max(10).default([]),
        confirm: z.literal('QUEUE_AND_EXECUTE'),
      }),
      run: ({ project_id, title, description, depends_on }) => once('task:' + title, async () => {
        if (project_id !== allowedProject) throw new Error('未授权项目');
        await checkArea();
        const parent = await project(project_id);
        if (parent.status !== 'active') throw new Error('项目未激活');
        for (const id of new Set(depends_on)) await task(project_id, id);
        const map = await get('map?scope=cecelia');
        if (map.scope_key !== 'cecelia' ||
            !map.nodes.some(node => node.key === nodeKey && routingTypes.has(node.type))) {
          throw new Error('项目配置的节点不在活动地图中');
        }
        const created = await post('tasks', {
          project_id, area_id: areaId, title, description, status: 'queued',
          task_type: 'codex_dev', change_kind: 'capability_change', mutation_intent: 'write',
          repo_hint: repo, map_scope_hint: [nodeKey], trigger_source: 'manual',
          payload: { executor: 'codex', director_request: true, depends_on: [...new Set(depends_on)] },
        });
        const row = await task(project_id, created.id);
        if (created.deduplicated === true) {
          return { id: row.id, project_id, created: false, conflict: 'existing_task' };
        }
        if (row.title !== title || row.task_type !== 'codex_dev') throw new Error('任务回读不符');
        const runStatus = ['triggered', 'running', 'completed', 'failed', 'blocked'].includes(row.payload?.run_status)
          ? row.payload.run_status : null;
        const runId = uuid.safeParse(row.payload?.current_run_id);
        const dispatcherStatus = runStatus === 'triggered' || runStatus === 'running' ? 'claimed' : 'waiting';
        return { id: row.id, project_id, title, status: row.status, created: true,
          dispatch_requested: true, dispatcher_status: dispatcherStatus, run_status: runStatus,
          run_id: runId.success ? runId.data : null };
      }),
    };

    const taskCommand = (name, confirm, body, expected) => ({
      write: true,
      destructiveHint: false,
      description: name + authorized,
      inputSchema: z.strictObject({ project_id: uuid, task_id: uuid, confirm: z.literal(confirm) }),
      run: ({ project_id, task_id }) => once(`${name}:${task_id}`, async () => {
        if (project_id !== allowedProject) throw new Error('未授权项目');
        const before = await task(project_id, task_id);
        if (body === 'block' ? before.status !== 'queued'
          : before.status !== 'blocked' || before.blocked_reason !== 'project_director') {
          throw new Error('任务不属于可逆的项目阻塞操作');
        }
        await post(`tasks/${task_id}/${body}`, body === 'block' ? { reason: 'project_director' } : {});
        const row = await task(project_id, task_id);
        if (row.status !== expected) throw new Error('任务状态回读不符');
        return { id: row.id, project_id, status: row.status };
      }),
    });
    tools.block_task = taskCommand('阻塞排队中的项目任务。', 'BLOCK_TASK', 'block', 'blocked');
    tools.unblock_task = taskCommand('仅解除项目 Director 设置的阻塞。任务重新入队后可能立即执行。', 'UNBLOCK_TASK', 'unblock', 'queued');

    tools.set_task_priority = {
      write: true,
      destructiveHint: false,
      description: '设置项目任务 P0/P1/P2 优先级并回读。' + authorized,
      inputSchema: z.strictObject({ project_id: uuid, task_id: uuid,
        priority: z.enum(['P0', 'P1', 'P2']), confirm: z.literal('SET_TASK_PRIORITY') }),
      run: ({ project_id, task_id, priority }) => once(`priority:${task_id}`, async () => {
        if (project_id !== allowedProject) throw new Error('未授权项目');
        await task(project_id, task_id);
        await patch(`tasks/tasks/${task_id}`, { priority });
        const row = await task(project_id, task_id);
        if (row.priority !== priority) throw new Error('优先级回读不符');
        return { id: row.id, project_id, priority };
      }),
    };

    tools.submit_owner_decision = {
      write: true,
      description: '按正式任务阻塞协议为已授权项目提交 owner_decision，不执行或代替 owner 审批。',
      inputSchema: z.strictObject({
        project_id: uuid, task_id: uuid, question: z.string().trim().min(1).max(2048),
        options: z.array(z.string().trim().min(1).max(512)).min(2).max(10),
        default: z.string().trim().min(1).max(512), deadline: z.string().datetime(),
        reversible: z.boolean(),
        confirm: z.literal('SUBMIT_OWNER_DECISION'),
      }),
      run: ({ project_id, task_id, question, options, default: defaultChoice, deadline, reversible }) =>
        once(`decision:${task_id}`, async () => {
        if (project_id !== allowedProject) throw new Error('未授权项目');
        const before = await task(project_id, task_id);
        const signature = `owner-decision:${task_id}`;
        const expectedDetail = { question, options, default: defaultChoice, deadline, reversible, waiting_on: 'human' };
        const hasProtocol = row => row.status === 'blocked' && row.blocked_reason === 'owner_decision' &&
          row.blocked_detail?.question === question && row.blocked_detail?.default === defaultChoice &&
          row.blocked_detail?.deadline === deadline && row.blocked_detail?.reversible === reversible &&
          row.blocked_detail?.waiting_on === 'human' && Array.isArray(row.blocked_detail?.options) &&
          row.blocked_detail.options.length === options.length &&
          row.blocked_detail.options.every((option, index) => option === options[index]);
        const findAction = pending => Array.isArray(pending?.actions) ? pending.actions.find(action =>
          action?.action_type === 'owner_decision' && action.status === 'pending_approval' &&
          action.source === 'owner_decision_guard' && action.signature === signature &&
          action.params?.task_id === task_id && action.context?.task_id === task_id &&
          uuid.safeParse(action.id).success) : null;
        if (hasProtocol(before)) {
          const existing = findAction(await get('pending-actions'));
          if (!existing) throw new Error('任务缺少可审批的负责人决策待办');
          return { action_id: existing.id, task_id, project_id,
            status: 'pending_approval', created: false };
        }
        if (before.status === 'blocked') throw new Error('任务已因其他原因阻塞');
        await post(`tasks/${task_id}/block`, { reason: 'owner_decision', detail: expectedDetail });
        const blocked = await task(project_id, task_id);
        if (!hasProtocol(blocked)) {
          throw new Error('负责人决策阻塞回读不符');
        }
        const action = findAction(await get('pending-actions'));
        if (!action || action.context?.question !== question || action.params?.default !== defaultChoice ||
            action.params?.reversible !== reversible) throw new Error('待决策协议回读不符');
        return { action_id: action.id, task_id, project_id, status: action.status, created: true };
      }),
    };
  }
  return tools;
}
