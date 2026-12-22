import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import { SignJWT, generateKeyPair, createLocalJWKSet, exportJWK } from 'jose';
import { createDirectorApp } from '../director.js';

const aud = 'director-test';
const email = 'reader@example.invalid';
const iss = 'https://zenithjoy.cloudflareaccess.com';
const assertion = 'Cf-Access-Jwt-Assertion';
const list = { method: 'tools/list' };
const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
const entry = fileURLToPath(new URL('../director.js', import.meta.url));
let app, jwks, publicKeys, privateKey, valid;

function sign(overrides = {}, key = privateKey, alg = 'RS256') {
  const exp = Math.floor(Date.now() / 1000) + 600;
  return new SignJWT({ iss, aud: [aud], email, exp, ...overrides })
    .setProtectedHeader({ alg, kid: 'fixture' }).sign(key);
}

function rpc(payload, token = valid) {
  const post = request(app).post('/mcp').set('Accept', 'application/json, text/event-stream');
  if (token) post.set(assertion, token);
  return post.send({ jsonrpc: '2.0', id: 1, ...payload });
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicKeys = { keys: [{ ...await exportJWK(pair.publicKey), kid: 'fixture' }] };
  jwks = createLocalJWKSet(publicKeys);
  valid = await sign();
});

beforeEach(() => {
  app = createDirectorApp({ aud, email, jwks });
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([{ DIRECTOR_ACCESS_AUD: aud }, { DIRECTOR_ACCESS_EMAIL: email }])(
  '启动进程缺少任一配置时退出且不打印身份', env => {
    const result = spawnSync(process.execPath, [entry], { env, encoding: 'utf8', timeout: 3000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DIRECTOR_ACCESS_AUD');
    expect(result.stderr).toContain('DIRECTOR_ACCESS_EMAIL');
    expect(result.stdout + result.stderr).not.toContain(email);
  },
);

it('启动入口只监听本机，使用固定 Access 证书验证签名，日志不含身份或签名', async () => {
  vi.stubEnv('DIRECTOR_ACCESS_AUD', aud);
  vi.stubEnv('DIRECTOR_ACCESS_EMAIL', email);
  const listen = vi.spyOn(express.application, 'listen').mockImplementation(function () { app = this; });
  const logs = ['log', 'info', 'warn', 'error', 'debug'].map(key => vi.spyOn(console, key).mockImplementation(() => {}));
  vi.resetModules();
  const original = process.argv;
  try {
    process.argv = [process.execPath, entry];
    await import('../director.js');
  } finally {
    process.argv = original;
  }
  expect(listen).toHaveBeenCalledExactlyOnceWith(8788, '127.0.0.1');
  fetch.mockResolvedValueOnce(Response.json(publicKeys));
  const response = await rpc(list).expect(200);
  expect(response.body.result.tools).toHaveLength(2);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(iss + '/cdn-cgi/access/certs', expect.objectContaining({
    method: 'GET', redirect: 'manual',
  }));
  const denied = await sign({ email: 'another@example.invalid' });
  await rpc(call('get_map_summary'), denied).expect(403);
  expect(fetch).toHaveBeenCalledTimes(1);
  const output = JSON.stringify(logs.map(log => log.mock.calls));
  for (const value of [email, 'another@example.invalid', valid, denied]) {
    expect(output.includes(value)).toBe(false);
  }
});

it('缺少必要配置时拒绝启动', () => {
  expect(() => createDirectorApp({ aud: '', email, jwks })).toThrow();
  expect(() => createDirectorApp({ aud, email: ' ', jwks })).toThrow();
});

it.each([list, call('get_deployment_status')])('$method 拒绝旧认证、明文身份、无效签名和错误声明', async payload => {
  const wrongKey = await generateKeyPair('RS256');
  const otherAlg = await generateKeyPair('PS256');
  const invalid = [
    null, 'malformed', await sign({}, wrongKey.privateKey), await sign({}, otherAlg.privateKey, 'PS256'),
    await sign({ iss: 'https://other.invalid' }), await sign({ aud: 'other' }),
    await sign({ aud: undefined }), await sign({ email: undefined }), await sign({ exp: undefined }),
    await sign({ exp: 1 }), await sign({ email: 'other@example.invalid' }),
  ];
  for (const token of invalid) {
    const response = await rpc(payload, token).set('Authorization', 'Bearer fixture')
      .set('Cf-Access-Authenticated-User-Email', email);
    expect([401, 403]).toContain(response.status);
    expect(response.text).not.toContain(email);
    expect(response.text).not.toContain('get_deployment_status');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('只开放 POST /mcp 和两个只读工具', async () => {
  for (const verb of ['get', 'delete']) {
    await request(app)[verb]('/mcp').set(assertion, valid).expect(405);
  }
  await request(app).post('/health').expect(404);
  const { body } = await rpc(list).expect(200);
  const tools = body.result.tools;
  expect(tools.map(t => t.name).sort()).toEqual(['get_deployment_status', 'get_map_summary']);
  for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
  const unknown = await rpc(call('get_service_logs'));
  expect(unknown.body.error || unknown.body.result?.isError).toBeTruthy();
  const extra = await rpc(call('get_map_summary', { url: 'https://example.invalid' }));
  expect(extra.body.error || extra.body.result?.isError).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

const map = {
  scope_key: 'cecelia', manifest_version: 13,
  nodes: [{ type: 'goal' }, { type: 'goal' }], edges: [{ type: 'has' }],
};
const health = { git_sha: 'a'.repeat(40), version: '1.445.593', uptime_seconds: 123 };

it.each([
  ['get_map_summary', 'map?scope=cecelia', map, {
    scope_key: 'cecelia', manifest_version: 13, nodes_by_type: { goal: 2 }, edges_by_type: { has: 1 },
  }],
  ['get_deployment_status', 'health', health, health],
])('%s 只返回固定 Brain 地址的摘要', async (name, path, source, expected) => {
  fetch.mockResolvedValueOnce(Response.json({ ...source, hidden: 'private' }));
  const { body } = await rpc(call(name)).expect(200);
  expect(JSON.parse(body.result.content[0].text)).toEqual(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(String(url)).toBe('http://127.0.0.1:5221/api/brain/' + path);
  expect(options.method ?? 'GET').toBe('GET');
  expect(options.redirect).toBe('error');
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

it('错误范围、上游失败和格式异常只返回脱敏的错误', async () => {
  fetch.mockResolvedValueOnce(Response.json({ ...map, scope_key: 'private' }))
    .mockResolvedValueOnce(new Response('private', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...health, git_sha: { private: true } }))
    .mockRejectedValueOnce(new Error('private'));
  for (const name of ['get_map_summary', 'get_map_summary', 'get_deployment_status', 'get_deployment_status']) {
    const result = await rpc(call(name)).expect(200);
    expect(result.body.result.isError).toBe(true);
    expect(result.text).not.toContain('private');
  }
});

it('同一身份连续请求触发限流', async () => {
  for (let i = 0; i < 20; i++) await rpc(list).expect(200);
  await rpc(list).expect(429);
});
