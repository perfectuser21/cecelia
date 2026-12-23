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

export function projectTools({ areaId, get, project }) {
  z.guid().parse(areaId);
  return {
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
      description: '列出授权部门下的项目。可按完整项目名称精确匹配，先查重再分页。',
      inputSchema: z.strictObject({ ...pagination, name: z.string().min(1).max(512).optional() }),
      async run({ limit = 20, offset = 0, name }) {
        const rows = await get('projects?area_id=' + areaId);
        const matches = rows.filter(r => r.area_id === areaId && (name === undefined || r.name === name));
        return {
          projects: scoped.array().parse(matches.slice(offset, offset + limit)),
          total: matches.length,
          next_offset: matches.length > offset + limit ? offset + limit : null,
        };
      },
    },
    get_project: {
      description: '读取授权部门的项目、简报摘要、任务计数和 Brain 记录的 Notion 页 ID。部门相同不代表关联价值流。',
      inputSchema: z.strictObject({ project_id: z.guid() }),
      async run({ project_id }) {
        const row = await project(project_id);
        if (row.id !== project_id || row.area_id !== areaId) throw new Error('项目不匹配');
        return {
          ...scoped.extend({
            children_count: z.int().nonnegative().optional(),
            completed_count: z.int().nonnegative().optional(),
          }).parse(row),
          brief: brief.nullish().parse(row.brief) ?? null,
          notion_id: notionId.parse(row.notion_props?.notion_id),
        };
      },
    },
  };
}
