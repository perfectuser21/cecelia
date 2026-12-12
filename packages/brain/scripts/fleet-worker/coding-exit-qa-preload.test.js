import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFleetFetch } from './coding-exit-qa-preload.mjs';

describe('隔离 Fleet 请求转发', () => {
  it('只转发指定 inspect，请求和认证原样送达本地 socket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'coding-exit-fleet-'));
    const socketPath = join(dir, 'worker.sock');
    let observed;
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      observed = { path: request.url, method: request.method,
        authorization: request.headers.authorization, body: Buffer.concat(chunks).toString() };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"receipt":{"status":"running"},"signature":"fixture"}');
    });
    await new Promise(resolve => server.listen(socketPath, resolve));
    try {
      const fetch = createFleetFetch({ socketPath });
      const body = JSON.stringify({ task_id: 'fixture' });
      const response = await fetch('http://127.0.0.1:9/coding/runs/inspect', {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ receipt: { status: 'running' }, signature: 'fixture' });
      expect(observed).toEqual({ path: '/coding/runs/inspect', method: 'POST', authorization: 'Bearer fixture', body });
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ['http://127.0.0.1:9/coding/runs/inspect?extra=1', 'POST'],
    ['https://example.com/coding/runs/inspect', 'POST'],
    ['http://127.0.0.1:9/coding/runs/inspect', 'GET'],
  ])('拒绝其他地址与方法 %s %s', async (url, method) => {
    await expect(createFleetFetch()(url, { method, body: '{}' })).rejects.toThrow('coding_exit_qa_network_denied');
  });
  it('将缺失和错误认证的启动尝试交隔离 broker 计数并拒绝', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'coding-exit-fleet-'));
    const socketPath = join(dir, 'worker.sock');
    const attempts = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      attempts.push({ path: request.url, authorization: request.headers.authorization ?? null,
        body: Buffer.concat(chunks).toString() });
      response.writeHead(405, { 'content-type': 'application/json' });
      response.end('{"error":"method_not_allowed"}');
    });
    await new Promise(resolve => server.listen(socketPath, resolve));
    try {
      const fetch = createFleetFetch({ socketPath });
      const url = 'http://127.0.0.1:9/coding/runs/start';
      expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(405);
      expect((await fetch(url, { method: 'POST', headers: { authorization: 'invalid' }, body: '{}' })).status).toBe(405);
      expect((await fetch(url, { method: 'GET' })).status).toBe(405);
      expect((await fetch(url, { method: 'POST', body: 'x'.repeat(4097) })).status).toBe(405);
      expect(attempts).toEqual([
        { path: '/coding/runs/start', authorization: null, body: '{}' },
        { path: '/coding/runs/start', authorization: 'invalid', body: '{}' },
        { path: '/coding/runs/start', authorization: null, body: '' },
        { path: '/coding/runs/start', authorization: null, body: '' },
      ]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('拒绝超长请求', async () => {
    await expect(createFleetFetch()('http://127.0.0.1:9/coding/runs/inspect', {
      method: 'POST', body: 'x'.repeat(4097),
    })).rejects.toThrow('coding_exit_qa_network_denied');
  });
  it('拒绝超出上限的响应', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'coding-exit-fleet-'));
    const socketPath = join(dir, 'worker.sock');
    const server = createServer((_request, response) => response.end('x'.repeat(4097)));
    await new Promise(resolve => server.listen(socketPath, resolve));
    try {
      await expect(createFleetFetch({ socketPath })('http://127.0.0.1:9/coding/runs/inspect', {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: '{}',
      })).rejects.toThrow('coding_exit_qa_response_oversize');
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('尊重调用方取消信号', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(createFleetFetch()('http://127.0.0.1:9/coding/runs/inspect', {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: '{}', signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
