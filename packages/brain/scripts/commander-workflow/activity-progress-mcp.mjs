import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const progressServer = 'foundation_activity_progress';
const protocol = 'foundation-activity-progress/v1';
const actions = ['start', 'delivered', 'fail'];
const program = fileURLToPath(import.meta.url);

function validProgress(value, keys) {
  return value && Object.keys(value).sort().join() === 'action,id'
    && keys.has(value.id) && actions.includes(value.action);
}

export function activityProgressMcpArgs(keys) {
  const prefix = `mcp_servers.${progressServer}`;
  return ['-c', `${prefix}.command=${JSON.stringify(process.execPath)}`,
    '-c', `${prefix}.args=${JSON.stringify([program, ...keys])}`,
    '-c', `${prefix}.enabled_tools=["report"]`];
}

export function readActivityProgress(event, keys, threadId) {
  const item = event?.params?.item;
  if (!threadId || event?.method !== 'item/completed' || event.params?.threadId !== threadId
    || item?.type !== 'mcpToolCall' || item.pluginId != null || item.server !== progressServer
    || item.tool !== 'report' || item.status !== 'completed' || item.error != null || item.result?.isError === true
    || !validProgress(item.arguments, keys)) return null;
  const result = item.result?.structuredContent;
  if (result?.protocol !== protocol || Object.keys(result).sort().join() !== 'action,id,protocol'
    || result.id !== item.arguments.id || result.action !== item.arguments.action) return null;
  return { id: result.id, action: result.action };
}

async function serve(keys) {
  const allowedKeys = new Set(keys);
  const tool = {
    name: 'report', description: '上报冻结 Activity 的执行进度。最终业务结果由独立验收核实。',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', enum: keys }, action: { type: 'string', enum: actions },
    }, required: ['id', 'action'], additionalProperties: false },
  };
  for await (const line of createInterface({ input: process.stdin })) {
    let request;
    try {
      if (Buffer.byteLength(line) > 16_384) return;
      request = JSON.parse(line);
      if (request?.id === undefined) continue;
      let result;
      if (request.method === 'initialize') result = {
        protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: progressServer, version: '1' },
      };
      else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools: [tool] };
      else if (request.method === 'tools/call' && request.params?.name === 'report'
        && validProgress(request.params.arguments, allowedKeys)) {
        const { id, action } = request.params.arguments;
        result = { content: [{ type: 'text', text: '已接收 Activity 进度' }], structuredContent: { protocol, id, action } };
      } else throw Error('invalid_progress_request');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch {
      const error = { code: -32602, message: 'invalid_progress_request' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, error }) + '\n');
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === program) await serve(process.argv.slice(2));
