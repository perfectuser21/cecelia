import { isCommerce } from './director-commerce.js';
import { z } from 'zod';

const pagination = {
  limit: z.int().min(1).max(50).optional(),
  offset: z.int().min(0).max(2_000_000_000).optional(),
};
const identity = z.object({ id: z.guid(), name: z.string().max(512) });
const scoped = identity.extend({ area_id: z.guid(), status: z.string().max(64).nullish() });
const brief = z.object({
  goal: z.string().max(2000).optional(),
  status: z.string().max(2000).optional(),
  facts: z.array(z.string().max(500)).optional(),
  open_questions: z.array(z.object({
    text: z.string().max(2000), closed_by_task: z.string().nullish(),
  })).optional(),
}).transform(({ goal, status, facts, open_questions }) => ({
  goal, status, facts: facts?.slice(-10),
  open_questions: open_questions?.filter(q => !q.closed_by_task).slice(0, 10).map(q => q.text),
}));
const notionId = z.union([z.guid(), z.string().regex(/^[a-f0-9]{32}$/i)]).catch(null);
const codingGoalSubmission = z.object({
  allowed: z.boolean(),
  blockers: z.array(z.enum([
    'repository_missing', 'repository_not_registered', 'repository_not_admitted', 'routing_unavailable',
    'write_disabled', 'not_authorized', 'grant_expired', 'project_inactive',
  ])).max(1),
  pathway: z.literal('brain_codex_dev_pstack'),
  workflow_directory: z.literal('separate'),
}).refine(value => value.allowed === (value.blockers.length === 0));

export function intakeEnabled(env) {
  return env.DIRECTOR_INTAKE_WRITE === '1' && Boolean(env.CECELIA_INTERNAL_TOKEN?.trim());
}

export const intakeReason = z.enum([
  'admitted', 'write_disabled', 'not_authorized', 'grant_expired', 'workflow_paused',
  'workflow_retired', 'definition_missing', 'definition_stale', 'release_unavailable',
  'input_mismatch', 'project_inactive', 'dependency_denied', 'planning_unavailable',
  'target_required', 'request_conflict', 'already_submitted', 'submitted', 'routing_unavailable',
]);
const workflow = identity.extend({
  key: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  category: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  status: z.enum(['active', 'paused', 'retired']),
  current_definition_id: z.guid().nullable(), admitted: z.boolean(),
  allowed: z.boolean(), reason: intakeReason,
}).refine(w => !w.allowed || (w.admitted && w.current_definition_id && w.status === 'active'));

export function projectTools({ areaId, get, project, commerce }, env = {}) {
  z.guid().parse(areaId);
  return {
    list_project_workflows: {
      description: '分页列出项目工作流。status 表示登记状态，current_definition_id 表示当前定义，admitted 表示执行准入。仅 allowed 为真时可请求，reason 说明原因。',
      inputSchema: z.strictObject({ project_id: z.guid(), ...pagination }),
      async run({ project_id, limit = 20, offset = 0 }) {
        await project(project_id);
        const query = new URLSearchParams({ area_id: areaId, project_id, limit, offset });
        const page = z.object({
          workflows: workflow.array().max(limit),
          next_offset: z.literal(offset + limit).nullable(),
        }).parse(await get('workflow-foundation/director/catalog?' + query));
        if (!intakeEnabled(env)) {
          page.workflows = page.workflows.map(w => w.allowed ? { ...w, allowed: false, reason: 'write_disabled' } : w);
        }
        return page;
      },
    },
    get_department: {
      description: '读取已授权部门的名称、ID 和归档状态。',
      inputSchema: z.strictObject({}),
      async run() {
        const area = await get('tasks/areas/' + areaId);
        if (area.id !== areaId) throw new Error('部门不匹配');
        return identity.extend({ archived: z.boolean().optional() }).parse(area);
      },
    },
    list_value_streams: {
      description: '读取授权部门的顶层价值流。分页基于原始树节点，空页也请检查 next_offset。',
      inputSchema: z.strictObject(pagination),
      async run({ limit = 20, offset = 0 }) {
        const rows = await get(`value-streams?area_id=${areaId}&limit=${limit + 1}&offset=${offset}`);
        const roots = rows.slice(0, limit).filter(r => r.area_id === areaId && r.parent_journey_id === null);
        return {
          value_streams: scoped.array().parse(roots),
          next_offset: rows.length > limit ? offset + limit : null,
        };
      },
    },
    list_projects: {
      description: '列出授权部门和单独授权的只读项目。可按完整项目名称精确匹配，先查重再分页。',
      inputSchema: z.strictObject({ ...pagination, name: z.string().min(1).max(512).optional() }),
      async run({ limit = 20, offset = 0, name }) {
        const rows = await get('projects?area_id=' + areaId);
        const visible = rows.filter(r => r.area_id === areaId && !isCommerce(r.id));
        if (commerce) {
          const extra = await commerce.get_project().catch(() => null);
          if (extra) visible.push(extra);
        }
        const matches = visible.filter(r => name === undefined || r.name === name);
        return {
          projects: scoped.array().parse(matches.slice(offset, offset + limit)),
          total: matches.length,
          next_offset: matches.length > offset + limit ? offset + limit : null,
        };
      },
    },
    get_project: {
      description: '读取授权部门的项目、简报摘要、任务计数、Notion 页 ID 与 coding 开发目标准入结果。coding 走 Brain→codex_dev→P-Stack，不经项目工作流目录。部门相同不代表关联价值流。',
      inputSchema: z.strictObject({ project_id: z.guid() }),
      async run({ project_id }) {
        const row = await project(project_id);
        if (row.id !== project_id || row.area_id !== areaId) throw new Error('项目不匹配');
        let coding = codingGoalSubmission.optional().parse(row.coding_goal_submission);
        if (coding?.allowed && !intakeEnabled(env)) {
          coding = { ...coding, allowed: false, blockers: ['write_disabled'] };
        }
        return {
          ...scoped.extend({
            children_count: z.int().nonnegative().optional(),
            completed_count: z.int().nonnegative().optional(),
          }).parse(row),
          brief: brief.nullish().parse(row.brief) ?? null,
          notion_id: notionId.parse(row.notion_props?.notion_id),
          ...(coding && { coding_goal_submission: coding }),
        };
      },
    },
  };
}
