import { afterEach, expect, it, vi } from 'vitest';

const url = 'https://api.openai.com/v1/agents/sessions';
const session = 'sess_legacy';
const turn = 'turn_legacy';

afterEach(() => vi.unstubAllGlobals());

it('加载客户端后一个事件循环内没有自行发起请求', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.resetModules();
  await import('./openai-agents-client.js');
  await new Promise(resolve => setImmediate(resolve));
  expect(fetch).not.toHaveBeenCalled();
});

it('旧入口仍以无环境请求运行并读取流、清理会话', async () => {
  const events = [
    { type: 'agent.session.created', session: { id: session } },
    { type: 'agent.session.turn.created', session_id: session, turn: { id: turn, subagent_id: null } },
    { type: 'agent.session.turn.output_text.done', session_id: session, turn_id: turn,
      item_id: 'msg_0', output_index: 0, content_index: 0, text: '旧接口正常' },
    { type: 'agent.session.turn.completed', session_id: session,
      turn: { id: turn, subagent_id: null, status: 'completed' } },
  ];
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(body, { status: 201, headers: { 'Content-Type': 'text/event-stream' } }))
    .mockResolvedValueOnce(Response.json({ id: session, object: 'agent.session.deleted', deleted: true }));
  const { runOpenAIAgent } = await import('./openai-agents-client.js');
  const result = await runOpenAIAgent({ apiKey: 'test-only', model: 'test-model', prompt: '测试', timeoutMs: 2000, fetchImpl: fetch });
  expect(result).toEqual({ text: '旧接口正常', sessionId: session, cleanupStatus: 'deleted' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][0]).toBe(url);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
    agent: { model: 'test-model' }, environment: { type: 'none' }, input: '测试', stream: true,
  });
  expect(fetch).toHaveBeenNthCalledWith(2, `${url}/${session}`, expect.objectContaining({ method: 'DELETE' }));
});
