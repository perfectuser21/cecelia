import { createAttemptCleanupOutboxStore } from './attempt-cleanup-outbox-store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREVIEW_STATES = new Set(['missing', 'terminal']);
const CONFIRMED_STATES = new Set(['cleaned', 'already_clean']);
const MAX_ATTEMPTS = 20;
const AUTHORIZED_MACHINE = 'us-mac-m4';

function timestamp(value, name) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`cleanup_reconciliation_${name}_missing`);
  return typeof value === 'string' ? value : parsed.toISOString();
}

function validateRequest({ attemptIds, machineId, apply, authorizedAttemptIds }) {
  if (!Array.isArray(attemptIds) || attemptIds.length === 0 || attemptIds.length > MAX_ATTEMPTS
      || attemptIds.some((id) => typeof id !== 'string' || !UUID.test(id))
      || new Set(attemptIds).size !== attemptIds.length) {
    throw new TypeError(`attemptIds must contain 1 to ${MAX_ATTEMPTS} unique UUIDs`);
  }
  if (typeof machineId !== 'string' || machineId.trim() === '' || machineId.length > 200) {
    throw new TypeError('machineId must be a nonblank string');
  }
  if (typeof apply !== 'boolean') throw new TypeError('apply must be a boolean');
  if (machineId !== AUTHORIZED_MACHINE) throw new TypeError('machineId is not authorized for reconciliation');
  if (!(authorizedAttemptIds instanceof Set) || authorizedAttemptIds.size === 0
      || attemptIds.some((id) => !authorizedAttemptIds.has(id))) {
    throw new TypeError('attemptIds are not in the deployed reconciliation allowlist');
  }
  if (apply && attemptIds.length !== 1) {
    throw new TypeError('apply accepts exactly one attemptId');
  }
}

function canonicalReceipt(row, status, evidence) {
  return {
    contract_version: 'attempt-cleanup-confirmation/v1',
    status,
    attempt_id: row.attempt_id,
    run_id: row.run_id,
    target_machine_id: row.target_machine_id,
    execution_transport: row.execution_transport,
    remote_job_id: row.remote_job_id,
    lease_owner: row.lease_owner,
    lease_generation: row.lease_generation,
    observed_status: evidence.observedStatus,
    attestation_sha256: evidence.attestationSha256,
  };
}

function snapshot(row) {
  return {
    outboxId: row.outbox_id,
    runId: row.run_id,
    targetMachineId: row.target_machine_id,
    executionTransport: row.execution_transport,
    remoteJobId: row.remote_job_id,
    leaseOwner: row.lease_owner,
    leaseGeneration: row.lease_generation,
    claimGeneration: String(row.claim_generation),
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    lastErrorAt: timestamp(row.last_error_at, 'last_error_at'),
    blockedAt: timestamp(row.blocked_at, 'blocked_at'),
  };
}

function assertMachine(row, machineId) {
  const attemptMachine = row.actual_machine_id ?? row.requested_machine_id ?? row.machine_id;
  if (row.target_machine_id !== machineId || attemptMachine !== machineId) {
    throw new Error('cleanup_reconciliation_machine_mismatch');
  }
}

function assertEligible(row, machineId) {
  assertMachine(row, machineId);
  if (row.status !== 'blocked' || row.attempt_status !== 'cancelled'
      || row.parent_run_terminal !== true || row.attempt_error_code !== 'parent_run_terminal'
      || !['done', 'failed'].includes(row.run_phase)) {
    throw new Error('cleanup_reconciliation_attempt_in_flight');
  }
  if (row.attempt_run_id !== row.run_id || row.execution_transport !== 'fleet-worker'
      || row.attempt_transport !== row.execution_transport
      || row.attempt_remote_job_id !== row.remote_job_id
      || typeof row.remote_job_id !== 'string' || row.remote_job_id.trim() === ''
      || typeof row.lease_owner !== 'string' || row.lease_owner.trim() === ''
      || !Number.isInteger(row.lease_generation)) {
    throw new Error('cleanup_reconciliation_identity_insufficient');
  }
}

async function loadRows(pool, attemptIds) {
  const { rows } = await pool.query(
    `SELECT outbox.id AS outbox_id,outbox.run_id,outbox.attempt_id,
            outbox.target_machine_id,outbox.execution_transport,outbox.remote_job_id,
            outbox.lease_owner,outbox.lease_generation,outbox.status,
            outbox.claim_generation::text AS claim_generation,outbox.receipt,
            outbox.last_error_code,outbox.last_error_message,
            outbox.last_error_at::text AS last_error_at,outbox.blocked_at::text AS blocked_at,
            attempt.run_id AS attempt_run_id,attempt.status AS attempt_status,
            attempt.error_code AS attempt_error_code,attempt.parent_run_terminal,
            attempt.actual_machine_id,attempt.requested_machine_id,attempt.machine_id,
            attempt.execution_transport AS attempt_transport,attempt.remote_job_id AS attempt_remote_job_id,
            run.phase AS run_phase
       FROM harness_attempt_cleanup_outbox outbox
       JOIN harness_attempts attempt ON attempt.id=outbox.attempt_id
       JOIN initiative_runs run ON run.id=outbox.run_id
      WHERE outbox.attempt_id=ANY($1::uuid[])
        AND outbox.status IN ('blocked','confirmed')
      ORDER BY outbox.attempt_id,outbox.created_at DESC`,
    [attemptIds],
  );
  const grouped = new Map();
  for (const row of rows) {
    const entries = grouped.get(row.attempt_id) ?? [];
    entries.push(row);
    grouped.set(row.attempt_id, entries);
  }
  return attemptIds.map((attemptId) => {
    const entries = grouped.get(attemptId) ?? [];
    if (entries.length !== 1) throw new Error('cleanup_reconciliation_record_not_unique');
    return entries[0];
  });
}

export async function reconcileAttemptCleanup({
  pool,
  transport,
  attemptIds,
  machineId,
  apply = false,
  storeFactory = createAttemptCleanupOutboxStore,
  reconciliationOwner = 'historical-cleanup-reconciliation',
  authorizedAttemptIds,
} = {}) {
  validateRequest({ attemptIds, machineId, apply, authorizedAttemptIds });
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new TypeError('pool query/connect is required');
  }
  if (!transport || typeof transport.inspect !== 'function' || typeof transport.terminal !== 'function') {
    throw new TypeError('cleanup reconciliation transport is required');
  }
  const rows = await loadRows(pool, attemptIds);
  const prepared = [];
  for (const row of rows) {
    assertMachine(row, machineId);
    if (row.status === 'confirmed') {
      prepared.push({ row, observation: null, alreadyConfirmed: true });
      continue;
    }
    assertEligible(row, machineId);
    const observation = await transport.inspect({
      attempt: { id: row.attempt_id, lease_owner: row.lease_owner, lease_generation: row.lease_generation },
      target: { machine: machineId },
    });
    if (observation?.attempt_id !== row.attempt_id || !PREVIEW_STATES.has(observation?.status)) {
      throw new Error('cleanup_reconciliation_resource_still_present');
    }
    prepared.push({ row, observation, alreadyConfirmed: false });
  }
  if (!apply) {
    return {
      mode: 'preview',
      results: prepared.map(({ row, observation, alreadyConfirmed }) => ({
        attempt_id: row.attempt_id,
        outcome: alreadyConfirmed ? 'already_confirmed' : 'eligible',
        ...(observation ? { observed_status: observation.status } : {}),
      })),
    };
  }
  const results = [];
  for (const item of prepared) {
    const { row, alreadyConfirmed } = item;
    if (alreadyConfirmed) {
      results.push({ attempt_id: row.attempt_id, outcome: 'already_confirmed' });
      continue;
    }
    const verified = await transport.terminal({
      attempt: { id: row.attempt_id, lease_owner: row.lease_owner, lease_generation: row.lease_generation },
      target: { machine: machineId },
    });
    if (verified?.attempt_id !== row.attempt_id || verified?.actual_machine_id !== machineId
        || verified?.attestation_status !== 'verified' || !CONFIRMED_STATES.has(verified?.status)) {
      throw new Error('cleanup_reconciliation_terminal_receipt_invalid');
    }
    if (!/^[0-9a-f]{64}$/.test(verified.attestation_sha256 ?? '')) {
      throw new Error('cleanup_reconciliation_terminal_receipt_invalid');
    }
    const receipt = canonicalReceipt(row, verified.status, {
      observedStatus: item.observation.status,
      attestationSha256: verified.attestation_sha256,
    });
    await storeFactory(pool).reconcileBlocked(row.attempt_id, {
      snapshot: snapshot(row),
      receipt,
      reconciliationOwner,
    });
    results.push({ attempt_id: row.attempt_id, outcome: 'confirmed', receipt });
  }
  return { mode: 'apply', results };
}
