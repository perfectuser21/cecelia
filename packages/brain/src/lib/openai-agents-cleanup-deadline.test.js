import { expect, it, vi } from 'vitest';
import { cleanupAgentSession } from './openai-agents-cleanup.js';

it('根回合一直不可见时在清理期限内返回未确认', async () => {
  const fetch = vi.fn(async (url, init) => {
    if (url.endsWith('/events') && init.method === 'POST') return Response.json({}, { status: 202 });
    if (url.endsWith('/turns?limit=100') && init.method === 'GET') {
      return Response.json({ data: [], has_more: false });
    }
    throw Error('unexpected request');
  });
  const started = Date.now();
  await expect(cleanupAgentSession(fetch, {}, 'sess_test', undefined, true, 200)).resolves.toBe('unconfirmed');
  expect(Date.now() - started).toBeLessThan(1500);
  expect(fetch.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(false);
}, 2000);
