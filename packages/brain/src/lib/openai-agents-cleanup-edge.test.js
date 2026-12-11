import { expect, it, vi } from 'vitest';
import { cleanupAgentSession } from './openai-agents-cleanup.js';

const url = 'https://api.openai.com/v1/agents/sessions/sess_test';
const deleted = { id: 'sess_test', object: 'agent.session.deleted', deleted: true };
const turn = { id: 'turn_test', session_id: 'sess_test', subagent_id: null, status: 'cancelled' };

it('回合仍运行时继续核验，终态后才删除', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ ...turn, status: 'in_progress' }))
    .mockResolvedValueOnce(Response.json(turn)).mockResolvedValueOnce(Response.json(deleted));
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', 'turn_test', true)).resolves.toBe('deleted');
  expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
    [`${url}/events`, 'POST'], [`${url}/turns/turn_test`, 'GET'],
    [`${url}/turns/turn_test`, 'GET'], [url, 'DELETE'],
  ]);
});

it.each([
  ['取消请求失败', new Response(null, { status: 500 }), null],
  ['回合身份不符', Response.json({}, { status: 202 }), Response.json({ ...turn, session_id: 'sess_other' })],
  ['回合为子代理', Response.json({}, { status: 202 }), Response.json({ ...turn, subagent_id: 'subagent_1' })],
  ['回合状态未知', Response.json({}, { status: 202 }), Response.json({ ...turn, status: 'unknown' })],
])('%s时不删除，也不报告清理成功', async (_, cancel, status) => {
  const fetch = vi.fn().mockResolvedValueOnce(cancel);
  if (status) fetch.mockResolvedValueOnce(status);
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', 'turn_test', true)).resolves.toBe('unconfirmed');
  expect(fetch.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
});

it.each([null, { ...deleted, id: 'sess_other' }, { ...deleted, deleted: false }])(
  '删除回执缺失或身份错误时不报告成功', async body => {
    const fetch = vi.fn().mockResolvedValue(body ? Response.json(body) : new Response(null, { status: 200 }));
    await expect(cleanupAgentSession(fetch, {}, 'sess_test', null, false)).resolves.toBe('unconfirmed');
  },
);

it('根回合身份未取得时取消后不猜测终态', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}, { status: 202 }));
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', undefined, true)).resolves.toBe('unconfirmed');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('超时前没有 turn 事件时从完整列表识别根回合，再核验终态并删除', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ data: [], has_more: false }))
    .mockResolvedValueOnce(Response.json({ data: [turn], has_more: false }))
    .mockResolvedValueOnce(Response.json(turn)).mockResolvedValueOnce(Response.json(deleted));
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', undefined, true)).resolves.toBe('deleted');
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    `${url}/events`, `${url}/turns?limit=100`, `${url}/turns?limit=100`, `${url}/turns/turn_test`, url,
  ]);
});

it('不完整回合列表不能作为清理成功的证据', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ data: [turn], has_more: true }));
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', undefined, true)).resolves.toBe('unconfirmed');
  expect(fetch.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
});
