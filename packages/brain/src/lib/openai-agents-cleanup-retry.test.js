import { expect, it, vi } from 'vitest';
import { cleanupAgentSession } from './openai-agents-cleanup.js';

it('终态后暂时冲突时重试删除，并确认实际回执', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ id: 'turn_test', session_id: 'sess_test', subagent_id: null, status: 'cancelled' }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ id: 'sess_test', object: 'agent.session.deleted', deleted: true }));
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', 'turn_test', true)).resolves.toBe('deleted');
  expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'DELETE', 'DELETE']);
});
