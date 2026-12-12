import { expect, it, vi } from 'vitest';
import { runOpenAIAgentWithSkill } from './openai-agents-client.js';

const root = 'https://api.openai.com/v1/agents/sessions';
const session = 'sess_worker';
const turn = 'turn_worker';
const action = { type: 'function_call', turn_id: turn, call_id: 'call_worker', name: 'worker_tool', arguments: { operation: 'probe' } };
const tool = { type: 'function', name: 'worker_tool', description: '调用本次运行绑定的工具', parameters: {
  type: 'object', properties: { operation: { type: 'string' } }, required: ['operation'], additionalProperties: false,
} };
const skill = { name: 'worker', files: [{ path: 'SKILL.md', content: '执行已绑定工具。' }] };
const evt = (type, more = {}) => ({ type, session_id: session, ...more });
const created = { type: 'agent.session.created', session: { id: session } };
const started = evt('agent.session.turn.created', { turn: { id: turn, subagent_id: null } });
const pending = evt('agent.session.requires_action', { session: { id: session, required_actions: [action] } });
const output = evt('agent.session.turn.output_text.done', { turn_id: turn, item_id: 'msg_1', output_index: 0, content_index: 0, text: '工具完成' });
const completed = evt('agent.session.turn.completed', { turn: { id: turn, subagent_id: null, status: 'completed' } });
function stream(events) {
  const text = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(text, { status: 201, headers: { 'Content-Type': 'text/event-stream' } });
}

it('仅执行已登记的待处理工具，将本机回执匹配原回合和调用再返回', async () => {
  const invoke = vi.fn(async () => ({ state: 'terminal', value: '本机结果' }));
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending, output, completed]);
    if (url === `${root}/${session}` && !options.method) return Response.json({ id: session, required_actions: [action] });
    if (url === `${root}/${session}/events` && options.method === 'POST') return new Response(null, { status: 202 });
    if (url === `${root}/${session}` && options.method === 'DELETE') return Response.json({ id: session, object: 'agent.session.deleted', deleted: true });
    throw Error('unexpected request');
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    fetchImpl, workerTool: { definition: tool, invoke } }, skill)).resolves.toMatchObject({ text: '工具完成', cleanupStatus: 'deleted' });
  expect(invoke).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith({ sessionId: session, turnId: turn, callId: action.call_id, arguments: action.arguments, signal: expect.any(AbortSignal) });
  const posted = fetchImpl.mock.calls.find(([url, options]) => url.endsWith('/events') && options.method === 'POST');
  expect(JSON.parse(posted[1].body).events).toEqual([{ type: 'agent.session.input.tool_result', turn_id: turn,
    call_id: action.call_id, success: true, output: JSON.stringify({ state: 'terminal', value: '本机结果' }) }]);
});

it('工具请求未在当前会话的待处理列表中时不执行本机操作', async () => {
  const invoke = vi.fn();
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending]);
    if (url === `${root}/${session}` && !options.method) return Response.json({ id: session, required_actions: [] });
    return new Response(null, { status: 503 });
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    fetchImpl, workerTool: { definition: tool, invoke } }, skill)).rejects.toMatchObject({ code: 'AGENTS_ACTION_REQUIRED' });
  expect(invoke).not.toHaveBeenCalled();
});

it('重复的同一调用重用第一次结果，不重复执行本机操作', async () => {
  const invoke = vi.fn(async () => ({ value: 7 }));
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending, pending, output, completed]);
    if (url === `${root}/${session}` && !options.method) return Response.json({ id: session, required_actions: [action] });
    if (url === `${root}/${session}/events` && options.method === 'POST') return new Response(null, { status: 202 });
    if (url === `${root}/${session}` && options.method === 'DELETE') return Response.json({ id: session, object: 'agent.session.deleted', deleted: true });
    throw Error('unexpected request');
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    fetchImpl, workerTool: { definition: tool, invoke } }, skill)).resolves.toMatchObject({ text: '工具完成' });
  expect(invoke).toHaveBeenCalledOnce();
  expect(fetchImpl.mock.calls.filter(([url, options]) => url.endsWith('/events') && options.method === 'POST')).toHaveLength(2);
});

it('未配置工具时保留原有拒绝行为', async () => {
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending]);
    return new Response(null, { status: 503 });
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    fetchImpl }, skill)).rejects.toMatchObject({ code: 'AGENTS_ACTION_REQUIRED' });
});

it('同一调用编号的参数改变时拒绝再次执行', async () => {
  const invoke = vi.fn(async () => ({ value: 7 }));
  const changed = { ...action, arguments: { operation: 'changed' } };
  const next = evt('agent.session.requires_action', { session: { id: session, required_actions: [changed] } });
  let reads = 0;
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending, next]);
    if (url === `${root}/${session}` && !options.method) return Response.json({ id: session, required_actions: [reads++ ? changed : action] });
    if (url === `${root}/${session}/events` && options.method === 'POST') return new Response(null, { status: 202 });
    return new Response(null, { status: 503 });
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    fetchImpl, workerTool: { definition: tool, invoke } }, skill)).rejects.toMatchObject({ code: 'AGENTS_ACTION_REQUIRED' });
  expect(invoke).toHaveBeenCalledOnce();
});

it('所有权取消后不提交工具结果', async () => {
  const controller = new AbortController();
  const invoke = vi.fn(async () => { controller.abort(); return { value: 7 }; });
  const fetchImpl = vi.fn(async (url, options) => {
    if (url === root && options.method === 'POST') return stream([created, started, pending]);
    if (url === `${root}/${session}` && !options.method) return Response.json({ id: session, required_actions: [action] });
    return new Response(null, { status: 503 });
  });
  await expect(runOpenAIAgentWithSkill({ apiKey: 'fixture', model: 'model', prompt: '执行', timeoutMs: 2000,
    signal: controller.signal, fetchImpl, workerTool: { definition: tool, invoke } }, skill)).rejects.toMatchObject({ code: 'AGENTS_CANCELLED' });
  const posts = fetchImpl.mock.calls.filter(([url, options]) => url.endsWith('/events') && options.method === 'POST');
  expect(posts.every(([, options]) => !JSON.parse(options.body).events.some(item => item.type === 'agent.session.input.tool_result'))).toBe(true);
});
