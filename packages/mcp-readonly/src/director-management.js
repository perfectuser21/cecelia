import { commerceReads, isCommerce } from './director-commerce.js';
import { z } from 'zod';
import { projectTools } from './director-projects.js';
import { readTools } from './director-reads.js';
import { writeTools } from './director-writes.js';

const uuid = z.string().uuid();
async function request(env, path, body, method = body ? 'POST' : 'GET') {
  const headers = {};
  if ((path === 'workflow-foundation/director/requests' ||
      path.startsWith('workflow-foundation/director/requests/')) && env.CECELIA_INTERNAL_TOKEN) {
    headers['X-Internal-Token'] = env.CECELIA_INTERNAL_TOKEN;
  }
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('http://127.0.0.1:5221/api/brain/' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Brain 请求失败');
  return response.json();
}

export function managementTools(env) {
  if (env.DIRECTOR_MANAGEMENT_READS !== '1') return {};
  const areaId = uuid.parse(env.DIRECTOR_AREA_ID).toLowerCase();
  const send = request.bind(null, env);
  const get = path => send(path);
  async function project(id) {
    if (isCommerce(id)) throw new Error('仅限主管部门项目');
    const row = await get('projects/' + uuid.parse(id));
    if (row.id !== id || row.area_id !== areaId) throw new Error('项目归属不符');
    return row;
  }
  async function task(projectId, id, includeMerge = false) {
    await project(projectId);
    const row = await get('tasks/' + uuid.parse(id) + (includeMerge ? '?director_project=' + projectId : ''));
    if (row.id !== id || row.project_id !== projectId || (row.area_id != null && row.area_id !== areaId)) {
      throw new Error('任务归属不符');
    }
    return row;
  }
  const context = { areaId, get, project, task };
  const commerce = commerceReads(context, env);
  const tools = { ...projectTools({ ...context, commerce }, env), ...readTools(context),
    ...writeTools({ ...context, post: send, patch: (path, body) => send(path, body, 'PATCH') }, env) };
  for (const [name, tool] of Object.entries(tools)) {
    const run = tool.run;
    tool.run = async args => {
      if (!isCommerce(args.project_id)) return run(args);
      if (!commerce || !Object.hasOwn(commerce, name)) throw new Error('未授权操作');
      return commerce[name](args);
    };
  }
  return tools;
}

export function registerManagement(server, registry) {
  for (const [name, { description, inputSchema, run, write = false, destructiveHint = write }] of Object.entries(registry)) {
    server.registerTool(name, {
      description, inputSchema,
      annotations: { readOnlyHint: !write, destructiveHint, idempotentHint: !write },
    }, async args => {
      try {
        const result = await run(inputSchema.parse(args));
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch {
        const text = write ? '未确认操作结果，请先回查项目或任务，不要自动重试。' : '无法读取，请核对归属和 Brain 状态。';
        return { isError: true, content: [{ type: 'text', text }] };
      }
    });
  }
}
