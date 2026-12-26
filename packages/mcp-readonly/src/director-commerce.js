import { z } from 'zod';
import { taskHead, verdict } from './director-reads.js';

const grant = z.object({
  id: z.literal('00f5e5fa-dd4f-4cf9-8fc3-4cb5c648ca4a'),
  area_id: z.literal('0f6a005f-6e00-4a99-aadb-15b1f31e832f'),
  name: z.string().min(1).max(512),
  status: z.literal('active'),
});
const projectId = grant.shape.id.value;
const task = taskHead.extend({ project_id: grant.shape.id, area_id: grant.shape.area_id.nullish() });

export function isCommerce(id) {
  return id?.toLowerCase() === projectId;
}

export function commerceReads({ areaId, get }, env) {
  if (areaId === grant.shape.area_id.value) throw new Error('不能将电商部设为主管部门');
  if (env.DIRECTOR_COMMERCE_READ !== '1') return null;

  async function get_project() {
    const area = await get('tasks/areas/' + grant.shape.area_id.value);
    if (area.id !== grant.shape.area_id.value || area.archived !== false) throw new Error('只读项目部门未启用');
    return grant.parse(await get('projects/' + projectId));
  }

  return {
    get_project,
    async list_tasks({ limit, offset }) {
      await get_project();
      const rows = await get(`tasks?project_id=${projectId}&limit=${limit + 1}&offset=${offset}`);
      const items = task.array().max(limit + 1).parse(rows);
      return { items: items.slice(0, limit), next_offset: items.length > limit ? offset + limit : null };
    },
    async get_task_result({ task_id, automation }) {
      if (automation) throw new Error('只读项目不支持自动验收');
      await get_project();
      const row = await get('tasks/' + task_id);
      const head = task.parse(row);
      if (head.id !== task_id) throw new Error('任务不符');
      const handoff = verdict.nullish().parse(row.result?.handoff);
      if (handoff && handoff.task_id !== task_id) throw new Error('交接归属不匹配');
      return { task: head, result: handoff ? { handoff } : { missing: ['handoff'] } };
    },
  };
}
