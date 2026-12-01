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
    local_container_naming: 'generation-v1',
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

const ABSENCE_CHECKS = [
  'attempt_state',
  'runner_container',
  'legacy_runner_container',
  'runtime_directory',
  'workspace',
  'workspace_admin',
  'workspace_ownership',
  'quarantine',
  'credential_consumption',
  'postgres_container',
  'postgres_network',
].map((kind) => ({ kind, status: 'missing', targets: [`fixture:${kind}`] }));

function identityGapFixture(overrides = {}) {
  const proveAbsence = vi.fn(async () => ({
    contract_version: 'attempt-cleanup-absence-proof/v1',
    status: 'absent',
    attempt_id: ATTEMPT_ID,
    actual_machine_id: 'us-mac-m4',
    lease_owner: 'historical-cleanup-owner',
    lease_generation: 0,
    observed_at: '2026-12-01T01:02:00.000Z',
    request_nonce: '44444444-4444-4444-8444-444444444444',
    checks: ABSENCE_CHECKS,
    discovered_targets: [],
    attestation_status: 'verified',
    attestation_sha256: 'b'.repeat(64),
    ...overrides.proof,
  }));
  return fixture({
    row: {
      execution_transport: null,
      remote_job_id: null,
      lease_owner: 'historical-cleanup-owner',
      lease_generation: 0,
      actual_machine_id: null,
      attempt_transport: null,
      attempt_remote_job_id: null,
      attempt_lease_owner: null,
      attempt_lease_generation: 0,
      ...overrides.row,
    },
    transport: { proveAbsence, ...overrides.transport },
  });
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

  it('reconciles the allowlisted identity gap only from a fresh Worker-signed exhaustive absence proof', async () => {
    const f = identityGapFixture();
    const result = await reconcileAttemptCleanup({
      ...f,
      attemptIds: [ATTEMPT_ID],
      machineId: 'us-mac-m4',
      apply: true,
      authorizedAttemptIds,
      authorizedAbsenceAttemptIds: new Set([ATTEMPT_ID]),
      now: () => Date.parse('2026-12-01T01:02:20.000Z'),
      nonce: () => '44444444-4444-4444-8444-444444444444',
    });

    expect(result).toMatchObject({
      mode: 'apply',
      results: [{ attempt_id: ATTEMPT_ID, outcome: 'confirmed' }],
    });
    expect(f.transport.inspect).not.toHaveBeenCalled();
    expect(f.transport.terminal).not.toHaveBeenCalled();
    expect(f.transport.proveAbsence).toHaveBeenCalledWith({
      attempt: {
        id: ATTEMPT_ID,
        lease_owner: 'historical-cleanup-owner',
        lease_generation: 0,
      },
      target: { machine: 'us-mac-m4' },
      requestNonce: '44444444-4444-4444-8444-444444444444',
    });
    expect(f.reconcileBlocked).toHaveBeenCalledWith(ATTEMPT_ID, expect.objectContaining({
      snapshot: expect.objectContaining({
        executionTransport: null,
        remoteJobId: null,
        actualMachineId: null,
        requestedMachineId: 'us-mac-m4',
        machineId: 'us-mac-m4',
        attemptTransport: null,
        attemptRemoteJobId: null,
        attemptLeaseOwner: null,
        attemptLeaseGeneration: 0,
      }),
      receipt: expect.objectContaining({
        contract_version: 'attempt-cleanup-absence-proof/v1',
        execution_transport: null,
        remote_job_id: null,
        prior_error_code: 'cleanup_cancel_unsupported',
        observed_status: 'absent',
        observation: expect.objectContaining({
          checks: ABSENCE_CHECKS,
          discovered_targets: [],
        }),
      }),
    }));
  });

  it.each([
    ['stale proof', { observed_at: '2026-12-01T01:00:00.000Z' }],
    ['wrong nonce', { request_nonce: '55555555-5555-4555-8555-555555555555' }],
    ['wrong lease', { lease_generation: 8 }],
    ['unverified proof', { attestation_status: 'unverified' }],
    ['resource present', { checks: ABSENCE_CHECKS.map((item, index) => index === 0 ? { ...item, status: 'present' } : item) }],
    ['incomplete checks', { checks: ABSENCE_CHECKS.slice(1) }],
    ['discovered target', { discovered_targets: ['docker:unexpected-owned-target'] }],
  ])('rejects identity-gap reconciliation with %s', async (_name, proof) => {
    const f = identityGapFixture({ proof });
    await expect(reconcileAttemptCleanup({
      ...f,
      attemptIds: [ATTEMPT_ID],
      machineId: 'us-mac-m4',
      apply: true,
      authorizedAttemptIds,
      authorizedAbsenceAttemptIds: new Set([ATTEMPT_ID]),
      now: () => Date.parse('2026-12-01T01:02:20.000Z'),
      nonce: () => '44444444-4444-4444-8444-444444444444',
    })).rejects.toThrow(/cleanup_reconciliation/);
    expect(f.storeFactory).not.toHaveBeenCalled();
  });

  it.each([
    ['non-terminal attempt',{attempt_status:'running'}],
    ['wrong parent error',{attempt_error_code:'other'}],
    ['non-terminal run',{run_phase:'executing'}],
    ['legacy naming',{local_container_naming:'legacy-unsuffixed'}],
  ])('rejects identity-gap %s',async(_name,rowOverride)=>{const f=identityGapFixture({row:rowOverride});await expect(reconcileAttemptCleanup({...f,attemptIds:[ATTEMPT_ID],machineId:'us-mac-m4',apply:true,authorizedAttemptIds,authorizedAbsenceAttemptIds:new Set([ATTEMPT_ID])})).rejects.toThrow(/cleanup_reconciliation/);expect(f.transport.proveAbsence).not.toHaveBeenCalled();});

  it('requires a singleton absence allowlist',async()=>{const f=identityGapFixture();await expect(reconcileAttemptCleanup({...f,attemptIds:[ATTEMPT_ID],machineId:'us-mac-m4',apply:true,authorizedAttemptIds,authorizedAbsenceAttemptIds:new Set([ATTEMPT_ID,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])})).rejects.toThrow(/cleanup_reconciliation/);expect(f.transport.proveAbsence).not.toHaveBeenCalled();});

  it('replays a confirmed absence receipt only while every frozen field still matches',async()=>{const receipt={contract_version:'attempt-cleanup-absence-proof/v1',status:'already_clean',attempt_id:ATTEMPT_ID,run_id:RUN_ID,target_machine_id:'us-mac-m4',execution_transport:null,remote_job_id:null,lease_owner:'historical-cleanup-owner',lease_generation:0,requested_machine_id:'us-mac-m4',machine_id:'us-mac-m4',actual_machine_id:null,attempt_lease_owner:null,attempt_lease_generation:0,local_container_naming:'generation-v1',attempt_status:'cancelled',attempt_error_code:'parent_run_terminal',parent_run_terminal:true,run_phase:'failed',prior_error_code:'cleanup_cancel_unsupported',prior_error_message:'historical cleanup blocked',prior_error_at:'2026-12-01T01:00:00.000Z',blocked_at:'2026-12-01T01:01:00.000Z'};const good=identityGapFixture({row:{status:'confirmed',receipt}});await expect(reconcileAttemptCleanup({...good,attemptIds:[ATTEMPT_ID],machineId:'us-mac-m4',apply:true,authorizedAttemptIds,authorizedAbsenceAttemptIds:new Set([ATTEMPT_ID])})).resolves.toMatchObject({results:[{outcome:'already_confirmed'}]});const raced=identityGapFixture({row:{status:'confirmed',receipt,attempt_lease_generation:1}});await expect(reconcileAttemptCleanup({...raced,attemptIds:[ATTEMPT_ID],machineId:'us-mac-m4',apply:true,authorizedAttemptIds,authorizedAbsenceAttemptIds:new Set([ATTEMPT_ID])})).rejects.toThrow('cleanup_reconciliation_confirmed_absence_invalid');});

  it('does not turn a failed Worker absence check into a cleanup confirmation', async () => {
    const f = identityGapFixture({
      transport: { proveAbsence: vi.fn(async () => { throw new Error('worker_check_failed'); }) },
    });
    await expect(reconcileAttemptCleanup({
      ...f,
      attemptIds: [ATTEMPT_ID],
      machineId: 'us-mac-m4',
      apply: true,
      authorizedAttemptIds,
      authorizedAbsenceAttemptIds: new Set([ATTEMPT_ID]),
    })).rejects.toThrow('worker_check_failed');
    expect(f.storeFactory).not.toHaveBeenCalled();
  });

  it('rejects an identity or lease race at the blocked-row CAS boundary', async () => {
    const f = identityGapFixture();
    f.reconcileBlocked.mockRejectedValueOnce(new Error('blocked_cleanup_snapshot_cas_miss'));
    await expect(reconcileAttemptCleanup({
      ...f,
      attemptIds: [ATTEMPT_ID],
      machineId: 'us-mac-m4',
      apply: true,
      authorizedAttemptIds,
      authorizedAbsenceAttemptIds: new Set([ATTEMPT_ID]),
      now: () => Date.parse('2026-12-01T01:02:20.000Z'),
      nonce: () => '44444444-4444-4444-8444-444444444444',
    })).rejects.toThrow('blocked_cleanup_snapshot_cas_miss');
  });
});
