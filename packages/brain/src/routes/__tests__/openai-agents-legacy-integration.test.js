import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createOpenAIAgentsRoutes } from '../openai-agents.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('真实路由使用旧客户端，拒绝额外环境与技能字段', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture-token');
  const session = 'sess_route_test';
  const turn = 'turn_route';
  const events = [
    { type: 'agent.session.created', session: { id: session } },
    { type: 'agent.session.turn.created', session_id: session, turn: { id: turn, subagent_id: null } },
    { type: 'agent.session.turn.output_text.done', session_id: session, turn_id: turn,
      item_id: 'msg_0', output_index: 0, content_index: 0, text: '路由结果' },
    { type: 'agent.session.turn.completed', session_id: session,
      turn: { id: turn, subagent_id: null, status: 'completed' } },
  ];
  const stream = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
  const upstream = vi.fn().mockResolvedValueOnce(new Response(stream, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ id: session, object: 'agent.session.deleted', deleted: true }));
  vi.stubGlobal('fetch', upstream);
  const app = express();
  app.use(express.json());
  app.use('/agents', createOpenAIAgentsRoutes({
    readConfig: () => ({ apiKey: 'fixture-key', model: 'test-model' }),
  }));
  await new Promise(resolve => setImmediate(resolve));
  expect(upstream).not.toHaveBeenCalled();

  const post = body => request(app).post('/agents/run').set('Authorization', 'Bearer fixture-token').send(body);
  for (const field of ['environment', 'skill', 'skills']) {
    expect((await post({ prompt: '测试', [field]: {} })).status).toBe(400);
  }
  expect((await request(app).post('/agents/run').send({ prompt: '测试' })).status).toBe(401);
  expect(upstream).not.toHaveBeenCalled();

  const response = await post({ prompt: ' 测试 ' });
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({ provider: 'openai-agents-api', model: 'test-model',
    text: '路由结果', session_id: session, cleanup_status: 'deleted' });
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream.mock.calls[0][0]).toBe('https://api.openai.com/v1/agents/sessions');
  expect(JSON.parse(upstream.mock.calls[0][1].body)).toEqual({
    agent: { model: 'test-model' }, environment: { type: 'none' }, input: '测试', stream: true,
  });
  expect(upstream).toHaveBeenNthCalledWith(2, `https://api.openai.com/v1/agents/sessions/${session}`,
    expect.objectContaining({ method: 'DELETE' }));
});
