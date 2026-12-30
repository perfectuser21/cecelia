import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isDeepStrictEqual } from 'node:util';
import { commerceReads, isCommerce } from './director-commerce.js';
import { z } from 'zod';
import { projectTools } from './director-projects.js';
import { DirectorReadError, readTools } from './director-reads.js';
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

export function managementTools(env, verifiedCompletion) {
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
    if (verifiedCompletion && includeMerge) {
      if (row.historical_delivery != null || Object.hasOwn(row.result ?? {}, 'historical_delivery') ||
          row.payload?.director_request !== true || !row.payload.director_request_id ||
          Object.hasOwn(row.payload, 'director_read_policy') || row.status !== 'in_progress' ||
          row.result?.director_delivery || !row.director_merge) throw new Error('不允许机器读取');
      for (const name of ['ship_terminal', 'handoff']) {
        const checked = verifiedCompletion[name];
        const saved = row.result[name];
        const prior = name === 'ship_terminal' && Array.isArray(saved?.pending_criteria)
          ? { ...saved, pending_criteria: [] } : saved;
        if (checked?.task_id !== id || (prior != null && !isDeepStrictEqual(prior, checked))) {
          throw new Error('任务终态与已核验交接冲突');
        }
        row.result[name] = checked;
      }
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
      } catch (error) {
        const messages = { AUTOMATION_NOT_AUTHORIZED: '未获自动读取授权。',
          AUTOMATION_POLICY_RESTRICTED: '任务策略限制自动读取。',
          CANDIDATE_MISMATCH: '指定候选与已授权候选不匹配。',
          DIRECTOR_VERSION_MISMATCH: 'Director 运行版本不匹配。' };
        if (!write && name === 'get_task_result' && error instanceof DirectorReadError &&
            Object.hasOwn(messages, error.code)) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: error.code, message: messages[error.code] }) }] };
        }
        const text = write ? '未确认操作结果，请先回查项目或任务，不要自动重试。' : '无法读取，请核对归属和 Brain 状态。';
        return { isError: true, content: [{ type: 'text', text }] };
      }
    });
  }
}

export async function readPrivateResult({ request, completion }, env) {
  if (request.name !== 'get_task_result' || request.arguments.automation || !completion) throw new Error('读取范围不符');
  const { get_task_result } = managementTools(env, completion);
  const server = new McpServer({ name: 'cecelia-director', version: '1.0.0' });
  registerManagement(server, { get_task_result });
  const client = new Client({ name: 'machine_consumer', version: '1' });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  await server.connect(receiver);
  try {
    await client.connect(caller);
    const reply = await client.callTool(request);
    if (reply.isError || reply.content?.length !== 1 || reply.content[0].type !== 'text') throw new Error('机器读取失败');
    return reply.content[0].text;
  } finally {
    await client.close();
    await server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  process.stdout.write(await readPrivateResult(JSON.parse(input), process.env));
}
