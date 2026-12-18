import { createAttemptCleanupOutboxStore } from './attempt-cleanup-outbox-store.js';
import { randomUUID } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREVIEW_STATES = new Set(['missing', 'terminal']);
const CONFIRMED_STATES = new Set(['cleaned', 'already_clean']);
const MAX_ATTEMPTS = 20;
const AUTHORIZED_MACHINE = 'us-mac-m4';
const ABSENCE_CONTRACT = 'attempt-cleanup-absence-proof/v1';
const ABSENCE_CHECKS = new Set(['attempt_state','runner_container','legacy_runner_container','runtime_directory','workspace','workspace_admin','workspace_ownership','quarantine','credential_consumption','postgres_container','postgres_network']);
const MAX_PROOF_AGE_MS = 60_000;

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
    actualMachineId: row.actual_machine_id,
    requestedMachineId: row.requested_machine_id,
    machineId: row.machine_id,
    attemptTransport: row.attempt_transport,
    attemptRemoteJobId: row.attempt_remote_job_id,
    attemptLeaseOwner: row.attempt_lease_owner,
    attemptLeaseGeneration: row.attempt_lease_generation,
    attemptStatus: row.attempt_status,
    attemptErrorCode: row.attempt_error_code,
    parentRunTerminal: row.parent_run_terminal,
    localContainerNaming: row.local_container_naming,
    runPhase: row.run_phase,
  };
}

function identityGap(row, machineId, authorizedAbsenceAttemptIds) {
  return authorizedAbsenceAttemptIds instanceof Set && authorizedAbsenceAttemptIds.size === 1 && authorizedAbsenceAttemptIds.has(row.attempt_id)
    && row.status === 'blocked' && row.attempt_status === 'cancelled'
    && row.attempt_error_code === 'parent_run_terminal' && row.parent_run_terminal === true
    && ['done','failed'].includes(row.run_phase) && row.local_container_naming === 'generation-v1'
    && row.target_machine_id === machineId && row.requested_machine_id === machineId && row.machine_id === machineId
    && row.actual_machine_id === null && row.execution_transport === null && row.remote_job_id === null
    && row.attempt_transport === null && row.attempt_remote_job_id === null
    && row.attempt_lease_owner === null && Number.isInteger(row.attempt_lease_generation)
    && typeof row.lease_owner === 'string' && row.lease_owner.length > 0 && Number.isInteger(row.lease_generation);
}

function verifyAbsenceProof(row, proof, { machineId, requestNonce, now }) {
  const observed = Date.parse(proof?.observed_at ?? '');
  const checks = Array.isArray(proof?.checks) ? proof.checks : [];
  const kinds = new Set(checks.map(x => x?.kind));
  if (proof?.contract_version !== ABSENCE_CONTRACT || proof?.status !== 'absent'
      || proof?.attempt_id !== row.attempt_id || proof?.actual_machine_id !== machineId
      || proof?.request_nonce !== requestNonce || proof?.lease_owner !== row.lease_owner
      || proof?.lease_generation !== row.lease_generation || proof?.attestation_status !== 'verified'
      || !/^[0-9a-f]{64}$/.test(proof?.attestation_sha256 ?? '')
      || !Number.isFinite(observed) || observed > now || now - observed > MAX_PROOF_AGE_MS
      || checks.length !== ABSENCE_CHECKS.size || kinds.size !== ABSENCE_CHECKS.size
      || [...ABSENCE_CHECKS].some(kind => !kinds.has(kind))
      || checks.some(x => x?.status !== 'missing' || !Array.isArray(x.targets) || x.targets.length === 0)
      || !Array.isArray(proof?.discovered_targets) || proof.discovered_targets.length !== 0) {
    throw new Error('cleanup_reconciliation_absence_proof_invalid');
  }
}

function absenceReceipt(row, proof) {
  return { contract_version: ABSENCE_CONTRACT, status: 'already_clean', attempt_id: row.attempt_id,
    run_id: row.run_id, target_machine_id: row.target_machine_id, execution_transport: null,
    remote_job_id: null, lease_owner: row.lease_owner, lease_generation: row.lease_generation,
    requested_machine_id:row.requested_machine_id,machine_id:row.machine_id,actual_machine_id:null,
    attempt_lease_owner:row.attempt_lease_owner,attempt_lease_generation:row.attempt_lease_generation,
    local_container_naming:row.local_container_naming,attempt_status:row.attempt_status,
    attempt_error_code:row.attempt_error_code,parent_run_terminal:row.parent_run_terminal,run_phase:row.run_phase,
    prior_error_code: row.last_error_code, prior_error_message: row.last_error_message,
    prior_error_at: timestamp(row.last_error_at,'last_error_at'), blocked_at: timestamp(row.blocked_at,'blocked_at'),
    observed_status: 'absent', attestation_sha256: proof.attestation_sha256,
    observation: { observed_at: proof.observed_at, checks: proof.checks, discovered_targets: proof.discovered_targets } };
}

function assertConfirmedAbsenceReplay(row,machineId,authorizedAbsenceAttemptIds){
  const receipt=row.receipt;
  if(receipt?.contract_version!==ABSENCE_CONTRACT)return false;
  const blocked={...row,status:'blocked'};
  if(!identityGap(blocked,machineId,authorizedAbsenceAttemptIds)
    || receipt.attempt_id!==row.attempt_id||receipt.run_id!==row.run_id||receipt.target_machine_id!==row.target_machine_id
    || receipt.execution_transport!==null||receipt.remote_job_id!==null||receipt.lease_owner!==row.lease_owner
    || receipt.lease_generation!==row.lease_generation||receipt.prior_error_code!==row.last_error_code
    || receipt.requested_machine_id!==row.requested_machine_id||receipt.machine_id!==row.machine_id||receipt.actual_machine_id!==null
    || receipt.attempt_lease_owner!==row.attempt_lease_owner||receipt.attempt_lease_generation!==row.attempt_lease_generation
    || receipt.local_container_naming!==row.local_container_naming||receipt.attempt_status!==row.attempt_status
    || receipt.attempt_error_code!==row.attempt_error_code||receipt.parent_run_terminal!==row.parent_run_terminal||receipt.run_phase!==row.run_phase
    || receipt.prior_error_message!==row.last_error_message||receipt.prior_error_at!==timestamp(row.last_error_at,'last_error_at')
    || receipt.blocked_at!==timestamp(row.blocked_at,'blocked_at'))throw new Error('cleanup_reconciliation_confirmed_absence_invalid');
  return true;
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
            attempt.lease_owner AS attempt_lease_owner,attempt.lease_generation AS attempt_lease_generation,
            attempt.local_container_naming,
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
  authorizedAbsenceAttemptIds,
  now = Date.now,
  nonce = randomUUID,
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
      assertConfirmedAbsenceReplay(row,machineId,authorizedAbsenceAttemptIds);
      prepared.push({ row, observation: null, alreadyConfirmed: true });
      continue;
    }
    if (identityGap(row, machineId, authorizedAbsenceAttemptIds)) {
      prepared.push({ row, observation: null, alreadyConfirmed: false, identityGap: true });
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
    if (item.identityGap) {
      if (typeof transport.proveAbsence !== 'function') throw new Error('cleanup_reconciliation_absence_transport_missing');
      const requestNonce = nonce();
      const verified = await transport.proveAbsence({attempt:{id:row.attempt_id,lease_owner:row.lease_owner,lease_generation:row.lease_generation},target:{machine:machineId},requestNonce});
      verifyAbsenceProof(row, verified, {machineId, requestNonce, now: now()});
      const receipt = absenceReceipt(row, verified);
      await storeFactory(pool).reconcileBlocked(row.attempt_id,{snapshot:snapshot(row),receipt,reconciliationOwner});
      results.push({attempt_id:row.attempt_id,outcome:'confirmed',receipt});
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
