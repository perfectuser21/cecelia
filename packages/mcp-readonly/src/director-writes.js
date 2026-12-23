import { z } from 'zod';

const uuid = z.string().uuid();
const label = z.string().trim().min(1).max(160);
const repo = 'https://github.com/perfectuser21/cecelia';
const routingTypes = new Set(['value_stream', 'capability', 'crosscut', 'prerequisite', 'backbone', 'feature']);

export function writeTools({ areaId, get, post, project, task }, env) {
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

  if (env.DIRECTOR_CREATE_PROJECT === '1') {
    tools.create_project = {
      write: true,
      description: '在指定授权部门新建规划中项目。先按名称查重，已有同名项目时返回原记录，不创建任务。',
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
          payload: { executor: 'codex', depends_on: [...new Set(depends_on)] },
        });
        const row = await task(project_id, created.id);
        if (created.deduplicated === true) {
          return { id: row.id, project_id, created: false, conflict: 'existing_task' };
        }
        if (row.title !== title || row.task_type !== 'codex_dev') throw new Error('任务回读不符');
        return { id: row.id, project_id, title, status: row.status, created: true };
      }),
    };
  }
  return tools;
}
