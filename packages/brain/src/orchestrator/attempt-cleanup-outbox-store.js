import { redactSecrets } from './failure-persistence.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CANONICAL_UINT_PATTERN = /^(0|[1-9][0-9]*)$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;
const MAX_CLAIM_OWNER_LENGTH = 200;
const MAX_ERROR_CODE_LENGTH = 200;
const MAX_ERROR_MESSAGE_LENGTH = 2_000;
const MAX_LEASE_SECONDS = 86_400;
const MAX_RETRY_SECONDS = 86_400;
const MAX_BATCH_LIMIT = 100;
const RECONCILIATION_LEASE_SECONDS = 60;

function requirePool(pool) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('pool.query is required');
  }
}

function requireNonblankString(value, name, maxLength) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new TypeError(`${name} must be a nonblank string of at most ${maxLength} characters`);
  }
  return value;
}

function requireIntegerInRange(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function requireId(id) {
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    throw new TypeError('id must be a UUID');
  }
  return id;
}

function requireClaimGeneration(value) {
  if (typeof value !== 'string'
      || !CANONICAL_UINT_PATTERN.test(value)
      || value.length > 19
      || BigInt(value) > MAX_BIGINT) {
    throw new TypeError('claimGeneration must be a canonical PostgreSQL BIGINT decimal string');
  }
  return value;
}

function normalizeReturnedGeneration(value) {
  if (typeof value === 'bigint') return requireClaimGeneration(value.toString());
  if (Number.isSafeInteger(value) && value >= 0) return requireClaimGeneration(String(value));
  return requireClaimGeneration(value);
}

function requireReceipt(receipt) {
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new TypeError('receipt must be an object');
  }
  const prototype = Object.getPrototypeOf(receipt);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('receipt must be a plain object');
  }
  let serialized;
  try {
    serialized = JSON.stringify(receipt);
  } catch (error) {
    throw new TypeError('receipt must be a JSON-serializable object', { cause: error });
  }
  if (typeof serialized !== 'string') {
    throw new TypeError('receipt must be a JSON-serializable object');
  }
  const canonical = JSON.parse(serialized);
  if (canonical === null || typeof canonical !== 'object' || Array.isArray(canonical)) {
    throw new TypeError('receipt JSON value must be an object');
  }
  return canonical;
}

function sanitizeError(errorCode, errorMessage) {
  const code = requireNonblankString(errorCode, 'errorCode', MAX_ERROR_CODE_LENGTH).trim();
  if (typeof errorMessage !== 'string' || errorMessage.trim() === '') {
    throw new TypeError('errorMessage must be a nonblank string');
  }
  return {
    errorCode: code,
    errorMessage: redactSecrets(errorMessage).slice(0, MAX_ERROR_MESSAGE_LENGTH),
  };
}

function normalizedRow(row) {
  if (!row) return null;
  return {
    ...row,
    claim_generation: normalizeReturnedGeneration(row.claim_generation),
  };
}

function validateAuthority(id, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('claim authority input is required');
  }
  return {
    id: requireId(id),
    claimOwner: requireNonblankString(
      input.claimOwner,
      'claimOwner',
      MAX_CLAIM_OWNER_LENGTH,
    ),
    claimGeneration: requireClaimGeneration(input.claimGeneration),
  };
}

function requireTimestamp(value, name) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${name} must be a timestamp string`);
  }
  return value;
}

function requireBlockedSnapshot(attemptId, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('reconciliation input is required');
  }
  const snapshot = input.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('snapshot must be an object');
  }
  const receipt = requireReceipt(input.receipt);
  const identity = {
    attemptId: requireId(attemptId),
    outboxId: requireId(snapshot.outboxId),
    runId: requireId(snapshot.runId),
    targetMachineId: requireNonblankString(snapshot.targetMachineId, 'targetMachineId', 200),
    executionTransport: requireNonblankString(snapshot.executionTransport, 'executionTransport', 200),
    remoteJobId: requireNonblankString(snapshot.remoteJobId, 'remoteJobId', 1_000),
    leaseOwner: requireNonblankString(snapshot.leaseOwner, 'leaseOwner', MAX_CLAIM_OWNER_LENGTH),
    leaseGeneration: requireIntegerInRange(snapshot.leaseGeneration, 'leaseGeneration', 0, 2_147_483_647),
    claimGeneration: requireClaimGeneration(snapshot.claimGeneration),
    lastErrorCode: requireNonblankString(snapshot.lastErrorCode, 'lastErrorCode', MAX_ERROR_CODE_LENGTH),
    lastErrorMessage: requireNonblankString(snapshot.lastErrorMessage, 'lastErrorMessage', MAX_ERROR_MESSAGE_LENGTH),
    lastErrorAt: requireTimestamp(snapshot.lastErrorAt, 'lastErrorAt'),
    blockedAt: requireTimestamp(snapshot.blockedAt, 'blockedAt'),
    reconciliationOwner: requireNonblankString(
      input.reconciliationOwner,
      'reconciliationOwner',
      MAX_CLAIM_OWNER_LENGTH,
    ),
    receipt,
  };
  const receiptIdentity = {
    attempt_id: identity.attemptId,
    run_id: identity.runId,
    target_machine_id: identity.targetMachineId,
    execution_transport: identity.executionTransport,
    remote_job_id: identity.remoteJobId,
    lease_owner: identity.leaseOwner,
    lease_generation: identity.leaseGeneration,
  };
  if (!['cleaned', 'already_clean'].includes(receipt.status)
      || receipt.contract_version !== 'attempt-cleanup-confirmation/v1'
      || Object.entries(receiptIdentity).some(([key, value]) => receipt[key] !== value)) {
    throw new TypeError('receipt identity must exactly match the blocked snapshot');
  }
  return identity;
}

export function createAttemptCleanupOutboxStore(pool) {
  requirePool(pool);

  return {
    async claimBatch({ claimOwner, leaseSeconds, limit } = {}) {
      const owner = requireNonblankString(
        claimOwner,
        'claimOwner',
        MAX_CLAIM_OWNER_LENGTH,
      );
      const lease = requireIntegerInRange(
        leaseSeconds,
        'leaseSeconds',
        1,
        MAX_LEASE_SECONDS,
      );
      const batchLimit = requireIntegerInRange(limit, 'limit', 1, MAX_BATCH_LIMIT);
      const { rows } = await pool.query(
        `WITH claimable AS (
           SELECT id
             FROM harness_attempt_cleanup_outbox
            WHERE (status = 'pending' AND available_at <= NOW())
               OR (status = 'leased' AND claim_expires_at <= NOW())
            ORDER BY created_at, id
            LIMIT $3
            FOR UPDATE SKIP LOCKED
         )
         UPDATE harness_attempt_cleanup_outbox AS outbox
            SET status = 'leased',
                claim_owner = $1,
                claim_generation = outbox.claim_generation + 1,
                claim_expires_at = NOW() + ($2 * INTERVAL '1 second'),
                delivery_attempts = outbox.delivery_attempts + 1,
                updated_at = NOW()
           FROM claimable
          WHERE outbox.id = claimable.id
         RETURNING outbox.*`,
        [owner, lease, batchLimit],
      );
      return rows.map(normalizedRow);
    },

    async confirm(id, input) {
      const authority = validateAuthority(id, input);
      const receipt = requireReceipt(input.receipt);
      const { rows } = await pool.query(
        `UPDATE harness_attempt_cleanup_outbox AS outbox
            SET status = 'confirmed',
                receipt = $4::jsonb,
                confirmed_at = NOW(),
                updated_at = NOW()
          WHERE id = $1::uuid
            AND status = 'leased'
            AND claim_owner = $2
            AND claim_generation = $3::bigint
         RETURNING outbox.*`,
        [authority.id, authority.claimOwner, authority.claimGeneration, receipt],
      );
      return normalizedRow(rows[0]);
    },

    async retry(id, input) {
      const authority = validateAuthority(id, input);
      const error = sanitizeError(input.errorCode, input.errorMessage);
      const retryAfterSeconds = requireIntegerInRange(
        input.retryAfterSeconds,
        'retryAfterSeconds',
        0,
        MAX_RETRY_SECONDS,
      );
      const { rows } = await pool.query(
        `UPDATE harness_attempt_cleanup_outbox AS outbox
            SET status = 'pending',
                claim_owner = NULL,
                claim_expires_at = NULL,
                available_at = NOW() + ($6 * INTERVAL '1 second'),
                last_error_code = $4,
                last_error_message = $5,
                last_error_at = NOW(),
                updated_at = NOW()
          WHERE id = $1::uuid
            AND status = 'leased'
            AND claim_owner = $2
            AND claim_generation = $3::bigint
         RETURNING outbox.*`,
        [
          authority.id,
          authority.claimOwner,
          authority.claimGeneration,
          error.errorCode,
          error.errorMessage,
          retryAfterSeconds,
        ],
      );
      return normalizedRow(rows[0]);
    },

    async block(id, input) {
      const authority = validateAuthority(id, input);
      const error = sanitizeError(input.errorCode, input.errorMessage);
      const { rows } = await pool.query(
        `UPDATE harness_attempt_cleanup_outbox AS outbox
            SET status = 'blocked',
                claim_owner = NULL,
                claim_expires_at = NULL,
                last_error_code = $4,
                last_error_message = $5,
                last_error_at = NOW(),
                blocked_at = NOW(),
                updated_at = NOW()
          WHERE id = $1::uuid
            AND status = 'leased'
            AND claim_owner = $2
            AND claim_generation = $3::bigint
         RETURNING outbox.*`,
        [
          authority.id,
          authority.claimOwner,
          authority.claimGeneration,
          error.errorCode,
          error.errorMessage,
        ],
      );
      return normalizedRow(rows[0]);
    },

    async reconcileBlocked(attemptId, input) {
      const identity = requireBlockedSnapshot(attemptId, input);
      if (typeof pool.connect !== 'function') {
        throw new TypeError('pool.connect is required for reconciliation');
      }
      const client = await pool.connect();
      let transactionOpen = false;
      try {
        await client.query('BEGIN');
        transactionOpen = true;
        const values = [
          identity.outboxId,
          identity.attemptId,
          identity.runId,
          identity.targetMachineId,
          identity.executionTransport,
          identity.remoteJobId,
          identity.leaseOwner,
          identity.leaseGeneration,
          identity.claimGeneration,
          identity.lastErrorCode,
          identity.lastErrorMessage,
          identity.lastErrorAt,
          identity.blockedAt,
        ];
        const pendingResult = await client.query(
          `WITH transitioned AS (
           UPDATE harness_attempt_cleanup_outbox AS outbox
              SET status = 'pending',
                  claim_owner = NULL,
                  claim_expires_at = NULL,
                  available_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1::uuid
              AND attempt_id = $2::uuid
              AND run_id = $3::uuid
              AND target_machine_id = $4
              AND execution_transport = $5
              AND remote_job_id = $6
              AND lease_owner = $7
              AND lease_generation = $8
              AND claim_generation = $9::bigint
              AND last_error_code IS NOT DISTINCT FROM $10
              AND last_error_message IS NOT DISTINCT FROM $11
              AND last_error_at IS NOT DISTINCT FROM $12::timestamptz
              AND blocked_at IS NOT DISTINCT FROM $13::timestamptz
              AND status = 'blocked'
           RETURNING outbox.*
          ), exact_replay AS (
            SELECT outbox.*
              FROM harness_attempt_cleanup_outbox AS outbox
             WHERE outbox.id = $1::uuid
               AND outbox.attempt_id = $2::uuid
               AND outbox.status = 'confirmed'
               AND outbox.receipt = $14::jsonb
               AND NOT EXISTS (SELECT 1 FROM transitioned)
          )
          SELECT * FROM transitioned
          UNION ALL
          SELECT * FROM exact_replay`,
          [...values, identity.receipt],
        );
        if (pendingResult.rows.length === 0) {
          throw new Error('blocked_cleanup_snapshot_cas_miss');
        }
        if (pendingResult.rows[0].status === 'confirmed') {
          await client.query('COMMIT');
          transactionOpen = false;
          return normalizedRow(pendingResult.rows[0]);
        }
        const leased = await client.query(
          `UPDATE harness_attempt_cleanup_outbox AS outbox
              SET status = 'leased',
                  claim_owner = $2,
                  claim_generation = outbox.claim_generation + 1,
                  claim_expires_at = NOW() + ($3 * INTERVAL '1 second'),
                  delivery_attempts = outbox.delivery_attempts + 1,
                  updated_at = NOW()
            WHERE id = $1::uuid
              AND status = 'pending'
              AND claim_generation = $4::bigint
           RETURNING outbox.*`,
          [identity.outboxId, identity.reconciliationOwner, RECONCILIATION_LEASE_SECONDS, identity.claimGeneration],
        );
        if (leased.rows.length !== 1) throw new Error('blocked_cleanup_reconciliation_lease_failed');
        const claimGeneration = normalizeReturnedGeneration(leased.rows[0].claim_generation);
        const confirmed = await client.query(
          `UPDATE harness_attempt_cleanup_outbox AS outbox
              SET status = 'confirmed',
                  receipt = $4::jsonb,
                  confirmed_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1::uuid
              AND status = 'leased'
              AND claim_owner = $2
              AND claim_generation = $3::bigint
           RETURNING outbox.*`,
          [identity.outboxId, identity.reconciliationOwner, claimGeneration, identity.receipt],
        );
        if (confirmed.rows.length !== 1) throw new Error('blocked_cleanup_reconciliation_confirm_failed');
        const decision = await client.query(
          `WITH reconciliation_lock AS MATERIALIZED (
             SELECT pg_advisory_xact_lock(hashtext($1::text))
           ), next_hop AS (
             SELECT COALESCE(MAX(hop), 0) + 1 AS hop
               FROM orchestrator_decision_log
               CROSS JOIN reconciliation_lock
              WHERE run_id = $1::uuid
           )
           INSERT INTO orchestrator_decision_log
             (run_id,hop,observed,derived_phase,gate_verdict,action,detail)
           SELECT $1::uuid,next_hop.hop,$2::jsonb,run.phase,'allow',
                  'effect:attempt_cleanup_confirmed',
                  jsonb_build_object('receipt',$2::jsonb,'outbox_id',$3::text,
                                     'claim_owner',$4::text,'claim_generation',$5::text,
                                     'reconciliation',true)
             FROM next_hop
             JOIN initiative_runs run ON run.id = $1::uuid
           RETURNING id`,
          [identity.runId, identity.receipt, identity.outboxId, identity.reconciliationOwner, claimGeneration],
        );
        if (decision.rows.length !== 1) throw new Error('cleanup_confirmation_decision_not_persisted');
        await client.query('COMMIT');
        transactionOpen = false;
        return normalizedRow(confirmed.rows[0]);
      } catch (error) {
        if (transactionOpen) await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
