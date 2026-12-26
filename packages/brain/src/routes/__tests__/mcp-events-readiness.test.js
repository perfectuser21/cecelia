import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpEventsRouter } from '../mcp-events.js';
import { startMcpEventsAfterMigrations } from '../../mcp-event-startup.js';

const originalToken = process.env.CECELIA_INTERNAL_TOKEN;
afterEach(() => { process.env.CECELIA_INTERNAL_TOKEN = originalToken; });

describe('MCP events readiness endpoint', () => {
  it('rejects event methods until the validated dispatcher is running, then reports ready without secrets', async () => {
    process.env.CECELIA_INTERNAL_TOKEN = 'internal-secret';
    const service = { list: vi.fn(() => ({ events: [] })) };
    const app = express().use(express.json()).use('/events', createMcpEventsRouter({ pool: {}, service }));
    const headers = { 'X-Internal-Token': 'internal-secret' };
    expect((await request(app).get('/events/readiness').set(headers)).body).toEqual({ ready: false });
    expect((await request(app).post('/events').set(headers).send({ method: 'events/list' })).status).toBe(503);
    const stop = await startMcpEventsAfterMigrations({ migrations: Promise.resolve(), pool: {},
      encryptionKey: Buffer.alloc(32, 9).toString('base64'), startDispatcher: async () => async () => {} });
    const ready = await request(app).get('/events/readiness').set(headers);
    expect(ready.body).toEqual({ ready: true });
    expect(JSON.stringify(ready.body)).not.toContain('secret');
    expect((await request(app).post('/events').set(headers).send({ method: 'events/list' })).status).toBe(200);
    await stop();
  });
});
