import { describe, expect, it, vi } from 'vitest';
import { reconcileAttemptCleanup } from '../attempt-cleanup-reconciliation.js';

const ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const OUTBOX_ID = '11111111-1111-4111-8111-111111111111';

function row(overrides = {}) {
  return {
    outbox_id: OUTBOX_ID,
    run_id: RUN_ID,
    attempt_id: ATTEMPT_ID,
    target_machine_id: 'us-mac-m4',
    execution_transport: 'fleet-worker',
    remote_job_id: 'container-exact',
    lease_owner: 'attempt-dispatcher',
    lease_generation: 7,
    status: 'blocked',
    claim_generation: '4',
    receipt: null,
    last_error_code: 'cleanup_cancel_unsupported',
    last_error_message: 'historical cleanup blocked',
    last_error_at: new Date('2026-12-01T01:00:00Z'),
    blocked_at: new Date('2026-12-01T01:01:00Z'),
    attempt_run_id: RUN_ID,
    attempt_status: 'cancelled',
    attempt_error_code: 'parent_run_terminal',
    parent_run_terminal: true,
    actual_machine_id: 'us-mac-m4',
    requested_machine_id: 'us-mac-m4',
    machine_id: 'us-mac-m4',
    attempt_transport: 'fleet-worker',
    attempt_remote_job_id: 'container-exact',
    run_phase: 'failed',
    ...overrides,
  };
}

function fixture(overrides = {}) {
  const pool = { query: vi.fn(async () => ({ rows: [row(overrides.row)] })), connect: vi.fn() };
  const transport = {
    inspect: vi.fn(async () => ({ status: 'missing', attempt_id: ATTEMPT_ID })),
    terminal: vi.fn(async () => ({
      status: 'already_clean', attempt_id: ATTEMPT_ID,
      actual_machine_id: 'us-mac-m4', attestation_status: 'verified',
      attestation_sha256: 'a'.repeat(64),
    })),
    ...overrides.transport,
  };
  const reconcileBlocked = vi.fn(async () => ({ status: 'confirmed' }));
  const storeFactory = vi.fn(() => ({ reconcileBlocked }));
  return { pool, transport, storeFactory, reconcileBlocked };
}

describe('historical attempt cleanup reconciliation', () => {
  const authorizedAttemptIds = new Set([ATTEMPT_ID]);

  it('previews only the explicit attempt without terminalizing or writing', async () => {
    const f = fixture();
    await expect(reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'us-mac-m4', authorizedAttemptIds,
    })).resolves.toEqual({
      mode: 'preview',
      results: [{ attempt_id: ATTEMPT_ID, outcome: 'eligible', observed_status: 'missing' }],
    });
    expect(f.transport.inspect).toHaveBeenCalledOnce();
    expect(f.transport.terminal).not.toHaveBeenCalled();
    expect(f.storeFactory).not.toHaveBeenCalled();
  });

  it('applies only an HMAC-verified terminal receipt and passes the frozen snapshot to CAS', async () => {
    const f = fixture();
    const result = await reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'us-mac-m4', apply: true, authorizedAttemptIds,
    });
    expect(result.mode).toBe('apply');
    expect(result.results[0]).toMatchObject({ attempt_id: ATTEMPT_ID, outcome: 'confirmed' });
    expect(f.reconcileBlocked).toHaveBeenCalledWith(ATTEMPT_ID, expect.objectContaining({
      snapshot: expect.objectContaining({
        outboxId: OUTBOX_ID,
        remoteJobId: 'container-exact',
        leaseOwner: 'attempt-dispatcher',
        leaseGeneration: 7,
      }),
      receipt: expect.objectContaining({
        status: 'already_clean',
        target_machine_id: 'us-mac-m4',
        remote_job_id: 'container-exact',
      }),
    }));
  });

  it.each([
    ['in-flight resource', {}, { inspect: vi.fn(async () => ({ status: 'running', attempt_id: ATTEMPT_ID })) }],
    ['wrong machine', { target_machine_id: 'xian-mac-m4' }, {}],
    ['missing remote identity', { remote_job_id: null, attempt_remote_job_id: null }, {}],
  ])('rejects %s without terminalizing or writing', async (_name, rowOverride, transportOverride) => {
    const f = fixture({ row: rowOverride, transport: transportOverride });
    await expect(reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'us-mac-m4', apply: true, authorizedAttemptIds,
    })).rejects.toThrow(/cleanup_reconciliation/);
    expect(f.transport.terminal).not.toHaveBeenCalled();
    expect(f.storeFactory).not.toHaveBeenCalled();
  });

  it('rejects a terminal response without verified attestation', async () => {
    const f = fixture({ transport: {
      terminal: vi.fn(async () => ({
        status: 'already_clean', attempt_id: ATTEMPT_ID,
        actual_machine_id: 'us-mac-m4', attestation_status: 'unverified',
      })),
    } });
    await expect(reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'us-mac-m4', apply: true, authorizedAttemptIds,
    })).rejects.toThrow('cleanup_reconciliation_terminal_receipt_invalid');
    expect(f.storeFactory).not.toHaveBeenCalled();
  });

  it('does not disclose a confirmed record to a request for another machine', async () => {
    const f = fixture({ row: { status: 'confirmed' } });
    await expect(reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'xian-mac-m4', authorizedAttemptIds,
    })).rejects.toThrow('machineId is not authorized for reconciliation');
    expect(f.transport.inspect).not.toHaveBeenCalled();
    expect(f.transport.terminal).not.toHaveBeenCalled();
  });

  it('fails closed when the deployed exact-attempt allowlist is absent', async () => {
    const f = fixture();
    await expect(reconcileAttemptCleanup({
      ...f, attemptIds: [ATTEMPT_ID], machineId: 'us-mac-m4',
    })).rejects.toThrow('deployed reconciliation allowlist');
    expect(f.pool.query).not.toHaveBeenCalled();
  });
});
