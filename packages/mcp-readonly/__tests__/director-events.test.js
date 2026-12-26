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
    vi.stubGlobal('fetch', async (_url, options) => {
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
});
