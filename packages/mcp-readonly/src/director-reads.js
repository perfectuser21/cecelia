import { z } from 'zod';
import { redact } from './redact.js';

const id = z.guid();
const taskRef = { project_id: id, task_id: id };
const page = {
  limit: z.int().min(1).max(20).default(10),
  offset: z.int().min(0).max(100000).default(0),
};
const short = z.string().max(256);
const instant = z.iso.datetime({ offset: true }).nullish();
const taskHead = z.object({
  id, project_id: id, area_id: id.nullish(), title: z.string().max(1024),
  status: short, priority: short.nullish(), task_type: short.nullish(),
  updated_at: instant, completed_at: instant,
});

function slice(rows, { offset, limit }) {
  return {
    items: rows.slice(offset, offset + limit),
    next_offset: rows.length > offset + limit ? offset + limit : null,
  };
}

const step = z.object({ kind: short.optional(), title: short.optional() })
  .refine(item => item.kind || item.title);
const resultFields = z.object({
  status: short.nullish(),
  summary: z.string().transform(s => s.slice(0, 1500)).nullish(),
  handoff: z.object({
    task_id: id.nullish(), verdict: short.nullish(), created_at: instant,
    next_steps: z.array(z.unknown()).transform(steps => steps.slice(0, 10)
      .map(s => step.safeParse(typeof s === 'string' ? { title: s } : s))
      .filter(s => s.success).map(s => s.data)).optional(),
  }).nullish(),
  pending_resume: z.object({ status: short, created_at: instant }).nullish(),
});

export function readTools({ areaId, get, project, task }) {
  function sameProject(row, projectId, taskId) {
    const t = taskHead.parse(row);
    if (t.project_id !== projectId || (t.area_id && t.area_id !== areaId) ||
        (taskId && t.id !== taskId)) throw new Error('任务归属不匹配');
    return t;
  }

  return {
    list_tasks: {
      description: '分页读取指定项目任务的标题、状态、优先级和时间。',
      inputSchema: z.strictObject({ project_id: id, ...page }),
      async run({ project_id, limit, offset }) {
        await project(project_id);
        const rows = await get(`tasks?project_id=${project_id}&limit=${limit + 1}&offset=${offset}`);
        const items = z.array(taskHead).max(limit + 1).parse(rows)
          .map(t => sameProject(t, project_id));
        return { items: items.slice(0, limit), next_offset: items.length > limit ? offset + limit : null };
      },
    },
    get_task_result: {
      description: '读取指定项目的任务执行摘要、交接结论和待续状态，不返回原始载荷或日志。',
      inputSchema: z.strictObject(taskRef),
      async run({ project_id, task_id }) {
        const row = await task(project_id, task_id);
        const head = sameProject(row, project_id, task_id);
        const result = resultFields.nullish().parse(row.result) ?? null;
        if (result?.handoff?.task_id && result.handoff.task_id !== task_id) throw new Error('交接归属不匹配');
        return { task: head, result };
      },
    },
    get_task_dependencies: {
      description: '分页读取同项目任务的前置和后续依赖。无法核实的关联仅计数。',
      inputSchema: z.strictObject({ ...taskRef, ...page, limit: z.int().min(1).max(5).default(5) }),
      async run(args) {
        const { project_id, task_id } = args;
        sameProject(await task(project_id, task_id), project_id, task_id);
        const list = z.array(z.object({ id, edge_type: short.nullish() }));
        const deps = z.object({ task_id: z.literal(task_id), blocks: list, blocked_by: list })
          .parse(await get(`tasks/${task_id}/dependencies`));
        const edges = ['blocked_by', 'blocks'].flatMap(direction =>
          deps[direction].map(edge => ({ ...edge, direction })));
        const { items, next_offset } = slice(edges, args);
        const verified = await Promise.allSettled(items.map(async edge => {
          const { title, status } = sameProject(await task(project_id, edge.id), project_id, edge.id);
          return { ...edge, title, status };
        }));
        const visible = verified.filter(v => v.status === 'fulfilled').map(v => v.value);
        return { task_id, items: visible, unverified_count: items.length - visible.length, next_offset };
      },
    },
    get_worker_status: {
      description: '分页读取共享执行机在线情况和可用槽位，不含网络地址或系统元数据。',
      inputSchema: z.strictObject(page),
      async run(args) {
        const { servers } = z.object({ servers: z.array(z.object({
          id: short, online: z.boolean(), effectiveSlots: z.number().nonnegative().nullish(),
          observed_at: instant,
        })) }).parse(await get('fleet'));
        return slice(servers, args);
      },
    },
    list_pending_decisions: {
      description: '只读列出指定项目任务等待负责人决策的问题，不执行审批。',
      inputSchema: z.strictObject({ ...taskRef, ...page }),
      async run(args) {
        const { project_id, task_id } = args;
        sameProject(await task(project_id, task_id), project_id, task_id);
        const { actions } = z.object({ success: z.literal(true), actions: z.array(z.unknown()) })
          .parse(await get('pending-actions'));
        const selected = actions.filter(a => a?.action_type === 'owner_decision' &&
          a.status === 'pending_approval' && a.context?.task_id === task_id &&
          (a.context.project_id == null || a.context.project_id === project_id) &&
          (a.context.area_id == null || a.context.area_id === areaId));
        const { items, next_offset } = slice(selected, args);
        return { task_id, next_offset, items: z.array(z.object({
          id, expires_at: instant, context: z.object({
            title: short.nullish(), question: z.string().max(2048).nullish(),
          }),
        })).parse(items) };
      },
    },
    get_task_logs: {
      description: '分页读取指定项目任务日志；裁掉文件路径、凭据和超长行。',
      inputSchema: z.strictObject({ ...taskRef, ...page }),
      async run({ project_id, task_id, limit, offset }) {
        sameProject(await task(project_id, task_id), project_id, task_id);
        const raw = await get(`tasks/${task_id}/logs?limit=${limit}&offset=${offset}`);
        const parsed = z.object({ task_id: z.literal(task_id), logs: z.array(z.string()).max(20) }).parse(raw);
        return {
          task_id,
          logs: parsed.logs.map(line => redact(line).slice(0, 1000)),
          next_offset: parsed.logs.length === limit ? offset + limit : null,
        };
      },
    },
  };
}
