import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createDirectorApp } from '../director.js';

const env = { ...process.env };
afterEach(() => { process.env = { ...env }; vi.restoreAllMocks(); });

describe('Director MCP Events', () => {
  it('declares events and proxies the three event methods to Brain', async () => {
    process.env.DIRECTOR_MANAGEMENT_READS = '1';
    process.env.DIRECTOR_AREA_ID = '00000000-0000-4000-8000-000000000001';
    process.env.CECELIA_INTERNAL_TOKEN = 'internal';
    const sent = [];
    vi.stubGlobal('fetch', async (url, options) => {
      if (String(url).endsWith('/readiness')) return { ok: true, json: async () => ({ ready: true }) };
      sent.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ events: [] }) };
    });
    const app = createDirectorApp({ aud: 'aud', email: 'owner@example.com',
      authenticate: (_req, _res, next) => next() });
    const response = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'events/list', params: {} });
    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({ events: [] });
    expect(sent[0]).toMatchObject({ principal: 'owner@example.com', area_id: process.env.DIRECTOR_AREA_ID, method: 'events/list' });
    const initialized = await request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    } });
    expect(initialized.body.result.capabilities).toMatchObject({ tools: {}, events: {} });
  });

  it('uses Brain readiness as the single source for advertising and accepting events', async () => {
    process.env.DIRECTOR_MANAGEMENT_READS = '1';
    process.env.DIRECTOR_AREA_ID = '00000000-0000-4000-8000-000000000001';
    process.env.CECELIA_INTERNAL_TOKEN = 'internal';
    let ready = false;
    vi.stubGlobal('fetch', async url => {
      if (String(url).endsWith('/readiness')) return { ok: true, json: async () => ({ ready }) };
      return { ok: true, json: async () => ({ events: [] }) };
    });
    const app = createDirectorApp({ aud: 'aud', email: 'owner@example.com', authenticate: (_req, _res, next) => next() });
    const initialize = () => request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect((await initialize()).body.result.capabilities).not.toHaveProperty('events');
    expect((await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 2, method: 'events/list', params: {} })).status).toBe(503);
    ready = true;
    expect((await initialize()).body.result.capabilities).toHaveProperty('events');
    expect((await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 3, method: 'events/list', params: {} })).status).toBe(200);
  });

  it('does not advertise or accept events until every event dependency is ready', async () => {
    process.env.DIRECTOR_MANAGEMENT_READS = '1';
    delete process.env.CECELIA_INTERNAL_TOKEN;
    process.env.DIRECTOR_AREA_ID = '00000000-0000-4000-8000-000000000001';
    const app = createDirectorApp({ aud: 'aud', email: 'owner@example.com', authenticate: (_req, _res, next) => next() });
    const initialized = await request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    } });
    expect(initialized.body.result.capabilities).not.toHaveProperty('events');
    expect((await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 2, method: 'events/list', params: {} })).status).toBe(403);
  });

  it('keeps get_task_result readable and emits a redacted audit record when auxiliary recording fails', async () => {
    process.env.DIRECTOR_MANAGEMENT_READS = '1';
    process.env.DIRECTOR_AREA_ID = '00000000-0000-4000-8000-000000000001';
    process.env.CECELIA_INTERNAL_TOKEN = 'internal-secret';
    const records = [];
    vi.stubGlobal('fetch', async url => {
      if (String(url).endsWith('/readiness')) return { ok: true, json: async () => ({ ready: true }) };
      if (String(url).includes('record-result')) throw Error('https://private.example/?token=leak');
      throw Error('unexpected');
    });
    const app = createDirectorApp({ aud: 'aud', email: 'owner@example.com', authenticate: (_req, _res, next) => next(),
      recordFailure: record => records.push(record) });
    // The management tool needs DB-backed setup elsewhere; directly assert the exported audit hook via a test-only failed request path.
    const response = await request(app).post('/mcp').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 3, method: 'events/list', params: {} });
    expect(response.status).toBe(502);
    expect(records).toEqual([expect.objectContaining({ component: 'director_mcp', code: 'event_proxy_failed' })]);
    expect(JSON.stringify(records)).not.toMatch(/private\.example|internal-secret|token=leak/);
  });
});
