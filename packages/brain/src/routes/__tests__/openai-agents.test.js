import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createOpenAIAgentsRoutes } from '../openai-agents.js';

const root = '/api/brain/llm-service/agents';
const token = 'fixture-internal-token';
const key = 'fixture-project-key';

function appFor(runAgent, readConfig = () => ({ apiKey: key, model: 'gpt-6-astra' })) {
  const app = express();
  app.use(express.json());
  app.use(root, createOpenAIAgentsRoutes({ runAgent, readConfig }));
  return app;
}

function post(app, body, authorized = true) {
  const call = request(app).post(root + '/run');
  return (authorized ? call.set('Authorization', 'Bearer ' + token) : call).send(body);
}

afterEach(() => vi.unstubAllEnvs());

it('认证通过后使用服务端项目密钥，并读回 Agent 回执', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const runner = vi.fn().mockResolvedValue({
    text: 'AGENT_OK', sessionId: 'sess_test', cleanupStatus: 'deleted',
  });
  const response = await post(appFor(runner), { prompt: '  Hello  ', timeout_ms: 10_000 });
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({
    provider: 'openai-agents-api', model: 'gpt-6-astra', text: 'AGENT_OK', session_id: 'sess_test',
    cleanup_status: 'deleted',
  });
  expect(runner).toHaveBeenCalledOnce();
  expect(runner).toHaveBeenCalledWith({ apiKey: key, model: 'gpt-6-astra', prompt: 'Hello', timeoutMs: 10_000 });
  expect(response.text).not.toContain(key);
});

it('生产缺少内部鉴权时拒绝，密钥不进入未授权运行', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const runner = vi.fn();
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
  expect((await post(appFor(runner), { prompt: 'Hello' }, false)).status).toBe(503);
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  expect((await post(appFor(runner), { prompt: 'Hello' }, false)).status).toBe(401);
  expect(runner).not.toHaveBeenCalled();
});

it('拒绝调用方注入密钥、模型、环境或工具，并检查时限', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const runner = vi.fn();
  const app = appFor(runner);
  for (const field of ['apiKey', 'model', 'environment', 'tools']) {
    expect((await post(app, { prompt: 'Hello', [field]: 'bad' })).status).toBe(400);
  }
  expect((await post(app, { prompt: 'Hello', timeout_ms: 120_001 })).status).toBe(400);
  expect((await post(app, { prompt: ' '.repeat(20_001) + 'x' })).status).toBe(400);
  expect(runner).not.toHaveBeenCalled();
});

it('缺少项目密钥时不启动，且上游错误原文不会泄漏', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const runner = vi.fn().mockRejectedValue(Object.assign(new Error('private-upstream-detail'), { code: 'AGENTS_TIMEOUT' }));
  expect((await post(appFor(runner, () => ({})), { prompt: 'Hello' })).status).toBe(503);
  expect(runner).not.toHaveBeenCalled();
  const response = await post(appFor(runner), { prompt: 'Hello' });
  expect(response.status).toBe(504);
  expect(response.body.error.code).toBe('AGENTS_TIMEOUT');
  expect(response.text).not.toContain('private-upstream-detail');
});

it('同一个路由实例最多并发两个 Agent', async () => {
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const held = [];
  const runner = vi.fn(() => new Promise(resolve => held.push(resolve)));
  const app = appFor(runner);
  const first = post(app, { prompt: '1' }).then(response => response);
  const second = post(app, { prompt: '2' }).then(response => response);
  try {
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect((await post(app, { prompt: '3' })).status).toBe(429);
  } finally {
    for (const release of held) release({ text: 'ok', sessionId: 'sess_test', cleanupStatus: 'deleted' });
    await Promise.all([first, second]);
  }
});
