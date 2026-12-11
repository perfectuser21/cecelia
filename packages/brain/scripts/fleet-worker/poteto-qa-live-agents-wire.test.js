import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { openLiveAgentsSocket, requestLiveAgentsSocket } from './poteto-qa-live-agents-wire.mjs';

const endpoint = 'https://api.openai.com/v1/agents/sessions';
async function fixture(handler) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'poteto-live-wire-'));
  const socket = path.join(root, 'qa.sock');
  const server = await openLiveAgentsSocket(socket, handler);
  return { socket, async close() {
    await server.close();
    await fs.rmdir(root);
  }};
}

it('经本地套接字转发固定请求字段，丢弃认证头，并返回 SSE 与无正文的清理响应', async () => {
  const handler = vi.fn(async (_url, input) => input.method === 'POST'
    ? new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    : new Response(null, { status: 204 }));
  const wire = await fixture(handler);
  try {
    const reply = await requestLiveAgentsSocket(wire.socket, endpoint, {
      method: 'POST', body: '{}', headers: { Authorization: 'never_forwarded' },
    });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toBe('text/event-stream');
    expect(await reply.text()).toBe('data: {}\n\n');
    const cleanup = await requestLiveAgentsSocket(wire.socket, endpoint + '/sess_test', { method: 'DELETE' });
    expect(cleanup.status).toBe(204);
    expect(handler.mock.calls).toEqual([[endpoint, { method: 'POST', body: '{}' }],
      [endpoint + '/sess_test', { method: 'DELETE', body: undefined }]]);
  } finally {
    await wire.close();
  }
});

it('在入口拒绝无关的目标和超长请求而不调用适配器', async () => {
  const handler = vi.fn();
  const wire = await fixture(handler);
  try {
    await expect(requestLiveAgentsSocket(wire.socket, 'https://example.test/', { method: 'POST' }))
      .rejects.toThrow('poteto_qa_live_agents_wire_request_invalid');
    await expect(requestLiveAgentsSocket(wire.socket, endpoint, { method: 'POST', body: 'x'.repeat(9000) }))
      .rejects.toThrow('poteto_qa_live_agents_wire_request_invalid');
    expect(handler).not.toHaveBeenCalled();
  } finally {
    await wire.close();
  }
});
