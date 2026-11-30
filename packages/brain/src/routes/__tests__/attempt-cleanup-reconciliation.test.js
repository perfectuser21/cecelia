import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAttemptCleanupReconciliationRouter } from '../attempt-cleanup-reconciliation.js';

const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';
const originalToken = process.env.CECELIA_INTERNAL_TOKEN;

function app() {
  const server = express();
  server.use(express.json());
  server.use('/internal/attempt-cleanup', createAttemptCleanupReconciliationRouter({
    pool: { query: vi.fn(), connect: vi.fn() },
    transport: { inspect: vi.fn(), terminal: vi.fn() },
    authorizedAttemptIds: new Set([ATTEMPT_ID]),
  }));
  return server;
}

afterEach(() => {
  if (originalToken === undefined) delete process.env.CECELIA_INTERNAL_TOKEN;
  else process.env.CECELIA_INTERNAL_TOKEN = originalToken;
});

describe('attempt cleanup reconciliation route boundary', () => {
  it('requires internal auth before reading reconciliation input', async () => {
    process.env.CECELIA_INTERNAL_TOKEN = 'fixture-secret';
    const response = await request(app()).post('/internal/attempt-cleanup/reconcile').send({
      attempt_ids: [ATTEMPT_ID], machine_id: 'us-mac-m4',
    }).expect(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects an implicit or empty target list', async () => {
    process.env.CECELIA_INTERNAL_TOKEN = 'fixture-secret';
    const response = await request(app()).post('/internal/attempt-cleanup/reconcile')
      .set('Authorization', 'Bearer fixture-secret')
      .send({ machine_id: 'us-mac-m4' }).expect(400);
    expect(response.body.code).toBe('CLEANUP_RECONCILIATION_INPUT_INVALID');
  });
});
