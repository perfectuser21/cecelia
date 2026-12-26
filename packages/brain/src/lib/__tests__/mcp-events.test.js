import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createMcpEventService, eventCatalog, isPublicAddress, isReadableTaskResult, prepareWebhook, secureWebhookPost, startMcpEventDispatcher, validateCallbackUrl, validateWebhookSecret } from '../mcp-events.js';

const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');

describe('MCP Events protocol primitives', () => {
  it('publishes only webhook events with minimal schemas', () => {
    expect(eventCatalog()).toHaveLength(3);
    for (const event of eventCatalog()) {
      expect(event.delivery).toEqual(['webhook']);
      expect(event.inputSchema.additionalProperties).toBe(false);
      expect(event.payloadSchema.additionalProperties).toBe(false);
    }
  });

  it('rejects malformed secrets and unsafe callback URL shapes', () => {
    expect(() => validateWebhookSecret('whsec_eA==')).toThrow('webhook_secret_invalid');
    expect(() => validateCallbackUrl('http://events.example/callback')).toThrow('callback_url_invalid');
    expect(() => validateCallbackUrl('https://user@events.example/callback')).toThrow('callback_url_invalid');
    expect(() => validateCallbackUrl('https://events.example/callback#secret')).toThrow('callback_url_invalid');
    expect(validateCallbackUrl('https://events.example/callback').hostname).toBe('events.example');
    for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.0.2.1', '::1', '2001:db8::1']) expect(isPublicAddress(address)).toBe(false);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
  });

  it('uses Standard Webhooks bytes and never treats 2xx as user read', () => {
    const event = { eventId: 'evt_1', name: 'task.result_ready', timestamp: '2026-12-26T00:00:00.000Z', data: { project_id: 'p', task_id: 't', result_state: 'readable', acceptance: 'code_merged' }, cursor: null };
    const request = prepareWebhook({ id: 'sub_1', secret }, event, 1770000000);
    expect(request.headers['webhook-signature']).toMatch(/^v1,/);
    expect(request.headers['webhook-id']).toBe('evt_1');
    expect(JSON.parse(request.body)).toEqual(event);
  });

  it('rejects an oversized callback response exactly once without retaining its body', async () => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.destroy = error => {
      response.emit('error', error);
      response.emit('aborted');
      response.emit('close');
    };
    const requester = (_options, onResponse) => {
      const request = new EventEmitter();
      request.end = () => {
        onResponse(response);
        response.emit('data', Buffer.alloc(16 * 1024 + 1, 97));
      };
      request.destroy = error => request.emit('error', error);
      return request;
    };
    await expect(secureWebhookPost('https://events.example/cb', { headers: {}, body: '{}' }, {
      resolver: async () => [{ address: '8.8.8.8', family: 4 }], requester,
    })).rejects.toThrow('callback_response_too_large');
  });

  it('connects to a verified public IP while preserving the callback Host and TLS SNI', async () => {
    const response = new EventEmitter();
    response.statusCode = 204;
    response.complete = true;
    const calls = [];
    const requester = (options, onResponse) => {
      calls.push(options);
      const request = new EventEmitter();
      request.end = () => { onResponse(response); response.emit('end'); };
      request.destroy = error => request.emit('error', error);
      return request;
    };
    await secureWebhookPost('https://events.example:8443/cb?project=one', { headers: { 'X-Test': 'yes' }, body: '{}' }, {
      resolver: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }], requester,
    });
    expect(calls).toEqual([expect.objectContaining({
      protocol: 'https:', hostname: '8.8.8.8', family: 4, port: '8443', path: '/cb?project=one',
      servername: 'events.example', headers: { 'X-Test': 'yes', Host: 'events.example:8443' }, agent: false,
    })]);
    expect(calls[0]).not.toBeInstanceOf(URL);
    expect(calls[0]).not.toHaveProperty('lookup');
  });

  it('recognizes business-readable results but rejects runner bookkeeping', () => {
    for (const result of [
      { common_runner: { run_id: 'run-1' } },
      { foundation_runner: { run_id: 'run-1' }, foundation_agent_process: { status: 'running' } },
      { pending_resume: { status: 'queued' } },
    ]) expect(isReadableTaskResult({ status: 'in_progress', result })).toBe(false);
    for (const row of [
      { status: 'in_progress', result: { summary: 'business result' } },
      { status: 'in_progress', result: { handoff: { verdict: 'PASS' } } },
      { status: 'in_progress', result: { ship_candidate: { head_sha: 'a'.repeat(40) } } },
      { status: 'completed', result: {} },
    ]) expect(isReadableTaskResult(row)).toBe(true);
  });
});

describe('MCP Events persistence semantics', () => {
  it('canonicalizes renewal identity and verifies each callback before persistence', async () => {
    const writes = [];
    const db = { query: async (sql, values) => {
      if (sql.includes('SELECT p.id FROM projects')) return { rows: [{ id: 'project' }] };
      if (sql.startsWith('INSERT INTO mcp_event_subscriptions')) writes.push(values);
      return { rows: [], rowCount: 1 };
    } };
    const service = createMcpEventService({ pool: db, secretBox: { encrypt: () => 'sealed', decrypt: () => secret },
      deliver: async (_url, prepared) => ({ accepted: true, status: 200, body: JSON.stringify({ challenge: JSON.parse(prepared.body).challenge }) }) });
    const base = { principal: 'owner', area_id: '00000000-0000-4000-8000-000000000001', name: 'task.blocked', cursor: null,
      delivery: { mode: 'webhook', url: 'https://events.example/cb', secret } };
    const first = await service.subscribe({ ...base, arguments: { project_id: '00000000-0000-4000-8000-000000000002', task_id: '00000000-0000-4000-8000-000000000003' } });
    const renewed = await service.subscribe({ ...base, arguments: { task_id: '00000000-0000-4000-8000-000000000003', project_id: '00000000-0000-4000-8000-000000000002' } });
    expect(renewed.id).toBe(first.id);
    expect(writes).toHaveLength(2);
    expect(JSON.stringify(writes)).not.toContain(secret);
  });

  it('records webhook acceptance without conversation/read claims', async () => {
    const calls = [];
    const db = { query: async (sql, values) => {
      calls.push([sql, values]);
      if (sql.startsWith('UPDATE mcp_event_delivery_attempts a')) return { rows: [{ subscription_id: 'sub_1', event_id: 'evt_1', attempt_count: 0, url: 'https://events.example/cb', encrypted_secret: 'sealed' }] };
      return { rows: [], rowCount: 1 };
    } };
    const service = createMcpEventService({ pool: db, decryptSecret: () => secret,
      deliver: async () => ({ accepted: true, status: 204 }) });
    await service.deliverPending('sub_1', 'evt_1');
    const update = calls.find(([sql]) => sql.includes("status='accepted'"));
    expect(update[0]).toContain('http_status');
    expect(update[0]).not.toMatch(/read|wake|conversation/i);
  });

  it('fails closed on cross-principal unsubscribe', async () => {
    const db = { query: async sql => sql.startsWith('UPDATE mcp_event_subscriptions') ? { rowCount: 0, rows: [] } : { rows: [] } };
    const service = createMcpEventService({ pool: db, decryptSecret: value => value, deliver: async () => ({}) });
    await expect(service.unsubscribe({ id: 'sub_x', principal: 'other', area_id: 'area' })).rejects.toMatchObject({ message: 'event_subscription_denied', status: 403 });
  });

  it('claims a delivery atomically before sending it', async () => {
    const calls = [];
    const db = { query: async (sql) => {
      calls.push(sql);
      if (sql.startsWith('UPDATE mcp_event_delivery_attempts a')) return { rows: [] };
      return { rows: [], rowCount: 0 };
    } };
    const service = createMcpEventService({ pool: db, decryptSecret: () => secret,
      deliver: async () => { throw Error('must not send without claim'); } });
    expect(await service.deliverPending('sub_1', 'evt_1')).toEqual({ delivered: false });
    expect(calls[0]).toMatch(/UPDATE mcp_event_delivery_attempts a[\s\S]+RETURNING/);
  });

  it('reuses a successful principal and URL callback verification', async () => {
    let deliveries = 0;
    const db = { query: async sql => {
      if (sql.includes('SELECT p.id FROM projects')) return { rows: [{ id: 'project' }] };
      if (sql.includes('FROM mcp_event_callback_verifications')) return { rows: [{ ok: 1 }] };
      return { rows: [], rowCount: 1 };
    } };
    const service = createMcpEventService({ pool: db, secretBox: { encrypt: () => 'sealed', decrypt: () => secret },
      deliver: async () => { deliveries++; return { accepted: false }; } });
    await service.subscribe({ principal: 'owner', area_id: '00000000-0000-4000-8000-000000000001', name: 'task.blocked', cursor: null,
      arguments: { project_id: '00000000-0000-4000-8000-000000000002' }, delivery: { mode: 'webhook', url: 'https://events.example/cb', secret } });
    expect(deliveries).toBe(0);
  });

  it('restores a future retry with a one-shot startup timer', async () => {
    vi.useFakeTimers();
    let retryReads = 0;
    const client = { on: vi.fn(), query: vi.fn(), release: vi.fn() };
    const db = { connect: async () => client, query: async sql => {
      if (sql.startsWith('SELECT DISTINCT event_id')) return { rows: [{ event_id: 'evt_future' }] };
      if (sql.startsWith('SELECT subscription_id')) return { rows: [] };
      if (sql.startsWith('SELECT MIN')) return { rows: [{ next_attempt_at: retryReads++ ? null : new Date(Date.now() + 1000) }] };
      return { rows: [] };
    } };
    const stop = await startMcpEventDispatcher(db, { decryptSecret: value => value });
    await vi.advanceTimersByTimeAsync(1100);
    expect(retryReads).toBe(2);
    await stop();
    vi.useRealTimers();
  });

  it('records a redacted dispatcher failure and retains a recovery timer', async () => {
    vi.useFakeTimers();
    const records = [];
    let deliveries = 0;
    const client = { on: vi.fn(), query: vi.fn(), release: vi.fn() };
    const db = { connect: async () => client, query: async sql => {
      if (sql.startsWith('SELECT DISTINCT event_id')) return { rows: [{ event_id: 'evt_retryable' }] };
      if (sql.startsWith('SELECT subscription_id')) {
        deliveries++;
        if (deliveries === 1) throw Error('https://secret.example/cb?token=leak');
        return { rows: [] };
      }
      if (sql.startsWith('SELECT MIN')) return { rows: [] };
      return { rows: [] };
    } };
    const stop = await startMcpEventDispatcher(db, { decryptSecret: value => value,
      recordFailure: record => records.push(record), recoveryDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    expect(deliveries).toBe(2);
    expect(records).toEqual([expect.objectContaining({ component: 'mcp_event_dispatcher', event_id: 'evt_retryable', code: 'dispatch_failed' })]);
    expect(JSON.stringify(records)).not.toContain('secret.example');
    await stop(); vi.useRealTimers();
  });

  it('selects expired delivering leases through the real claim path', async () => {
    const calls = [];
    const db = { query: async sql => { calls.push(sql); return { rows: [] }; } };
    const service = createMcpEventService({ pool: db, decryptSecret: () => secret });
    await service.deliverEvent('evt_expired');
    expect(calls[0]).toMatch(/status='delivering'[\s\S]+lease_until<=NOW\(\)/);
  });
});
