import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TOONFLOW_RECOVERY_RESERVATION_KIND, withUnreservedToonflowRecovery } from './toonflow-recovery-lock.js';
import {
  inspectToonflowRecoveryCandidate, sameToonflowRecoveryRows,
} from './toonflow-recovery-preflight.js';
import {
  buildToonflowRecoveryQaBinding, readToonflowRecoveryQaProof, TOONFLOW_RECOVERY_QA_MAX_MS,
  validToonflowRecoveryQaActor, validToonflowRecoveryQaId, validToonflowRecoveryQaWorker,
} from './toonflow-recovery-qa-proof.js';
import { reserveToonflowShippingRecovery } from './toonflow-recovery-reservation.js';
import { verifyLockedToonflowRecoveryRoute } from './toonflow-recovery-route.js';
import { isToonflowRecoveryRequest } from './toonflow-recovery-identity.js';

const kind = 'toonflow_shipping_recovery_qa_session';
const blocked = code => ({ status: 'blocked', code });
const unavailable = () => blocked('TOONFLOW_RECOVERY_QA_SESSION_UNAVAILABLE');
const invalid = () => blocked('TOONFLOW_RECOVERY_QA_REQUEST_INVALID');

function onlyFields(value, fields) {
  return value != null && Object.keys(value).sort().join(',') === fields;
}

function validPin(pin) {
  return validToonflowRecoveryQaId(pin?.session_id) && validToonflowRecoveryQaId(pin?.authorization_id);
}

export function createToonflowRecoveryQaService(pool, {
  operator, worker, publicKey, authorizeWorker, ttlMs = TOONFLOW_RECOVERY_QA_MAX_MS, now = Date.now,
  ...services
} = {}) {
  const enabled = validToonflowRecoveryQaActor(operator) && validToonflowRecoveryQaWorker(worker)
    && publicKey && typeof authorizeWorker === 'function' && Number.isSafeInteger(ttlMs)
    && ttlMs > 0 && ttlMs <= TOONFLOW_RECOVERY_QA_MAX_MS;
  const workerPin = enabled ? { ...worker } : null;

  async function withWorker(next) {
    try {
      return await authorizeWorker(pool, workerPin, next) || unavailable();
    } catch (error) {
      if (error?.code === '55P03') return blocked('TOONFLOW_RECOVERY_BUSY');
      throw error;
    }
  }

  async function matchingEvidence(db, pin, state) {
    const { rows: [row] } = await db.query(`
      SELECT action_id, evidence FROM action_receipts
      WHERE id=$1 AND kind=$2 AND receipt_status='pending'
        AND evidence->>'state'=$3 AND evidence#>>'{approval,session_id}'=$4`,
    [pin.authorization_id, kind, state, pin.session_id]);
    const evidence = row?.evidence;
    const { approval, binding } = evidence ?? {};
    if (!evidence || !isDeepStrictEqual(approval?.worker, workerPin) || approval.actor !== operator
      || approval.authorization_id !== pin.authorization_id || !Number.isSafeInteger(approval.issued_at)
      || !Number.isSafeInteger(approval.expires_at) || approval.issued_at > now() || approval.expires_at <= now()
      || !isToonflowRecoveryRequest(evidence.request) || evidence.request.task_id !== row.action_id
      || binding?.task_id !== row.action_id || binding.actor === workerPin.qa_actor) return null;
    return evidence;
  }

  async function open(input) {
    if (!enabled) return unavailable();
    if (!onlyFields(input, 'authorization_id,request') || !validToonflowRecoveryQaId(input.authorization_id)
      || !isToonflowRecoveryRequest(input.request)) return invalid();
    if (await withWorker(() => true) !== true) return unavailable();
    const { authorization_id: authorizationId } = input;
    const request = { ...input.request };
    const observed = await inspectToonflowRecoveryCandidate(pool, request, services);
    if (observed.status !== 'candidate_verified') return observed;
    return withWorker(db => withUnreservedToonflowRecovery(db, request, async locked => {
      if (!sameToonflowRecoveryRows(observed.original, locked)) return unavailable();
      const { identity, scope } = observed;
      const routeId = await verifyLockedToonflowRecoveryRoute({ ...locked, identity });
      const binding = buildToonflowRecoveryQaBinding({ task: locked.task, identity, scope, routeId }, request);
      if (!binding || binding.actor === workerPin.qa_actor) return unavailable();
      const issuedAt = now();
      if (!Number.isSafeInteger(issuedAt)) return unavailable();
      const { rows: [previous] } = await locked.client.query(`
        SELECT evidence FROM action_receipts WHERE id=$1 AND action_id=$2 AND kind=$3 AND receipt_status='pending'`,
      [authorizationId, request.task_id, kind]);
      if (previous) {
        const { approval, state } = previous.evidence;
        if (!isDeepStrictEqual(previous.evidence.binding, binding) || !isDeepStrictEqual(previous.evidence.request, request)
          || !isDeepStrictEqual(approval?.worker, workerPin) || approval.actor !== operator || approval.expires_at <= issuedAt
          || !['ready', 'claimed'].includes(state)) return unavailable();
        return { status: state, session_id: approval.session_id, authorization_id: authorizationId, expires_at: approval.expires_at };
      }
      const { rowCount: active } = await locked.client.query(`
        SELECT 1 FROM action_receipts WHERE action_id=$1 AND kind=$2 AND receipt_status='pending'
          AND evidence#>'{approval,expires_at}' > to_jsonb($3::bigint) LIMIT 1`, [request.task_id, kind, issuedAt]);
      if (active) return unavailable();
      const approval = { session_id: randomUUID(), authorization_id: authorizationId, actor: operator,
        worker: workerPin, issued_at: issuedAt, expires_at: issuedAt + ttlMs };
      const evidence = { request, approval, binding, state: 'ready' };
      const { rows: [saved] } = await locked.client.query(`
        INSERT INTO action_receipts (id, action_id, kind, target, evidence)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING RETURNING evidence`,
      [authorizationId, request.task_id, kind, identity.url, evidence]);
      if (!saved) return unavailable();
      if (!isDeepStrictEqual(saved.evidence, evidence)) throw Error('TOONFLOW_RECOVERY_QA_SESSION_READBACK_FAILED');
      return { status: 'ready', session_id: approval.session_id, authorization_id: authorizationId, expires_at: approval.expires_at };
    }));
  }

  async function withCurrentSession(pin, state, next) {
    if (!enabled) return unavailable();
    if (!onlyFields(pin, 'authorization_id,session_id') || !validPin(pin)) return invalid();
    if (await withWorker(() => true) !== true) return unavailable();
    const evidence = await matchingEvidence(pool, pin, state);
    if (!evidence) return unavailable();
    const observed = await inspectToonflowRecoveryCandidate(pool, evidence.request, services);
    if (observed.status !== 'candidate_verified') return observed;

    return withWorker(db => withUnreservedToonflowRecovery(db, evidence.request, async locked => {
      if (!sameToonflowRecoveryRows(observed.original, locked)) return unavailable();
      const { identity, scope } = observed;
      const routeId = await verifyLockedToonflowRecoveryRoute({ ...locked, identity });
      const binding = buildToonflowRecoveryQaBinding({ task: locked.task, identity, scope, routeId }, evidence.request);
      const current = await matchingEvidence(locked.client, pin, state);
      if (!isDeepStrictEqual(binding, evidence.binding) || !isDeepStrictEqual(current, evidence)) return unavailable();
      return next(locked.client, current);
    }));
  }

  async function consume(pin) {
    return withCurrentSession(pin, 'ready', async (client, evidence) => {
      const { rows: [row] } = await client.query(`
        UPDATE action_receipts SET evidence=jsonb_set(evidence,'{state}','"claimed"'),updated_at=NOW()
        WHERE id=$1 AND kind=$2 AND receipt_status='pending' AND evidence=$3
          AND evidence#>'{approval,expires_at}' > to_jsonb($4::bigint)
        RETURNING evidence`, [pin.authorization_id, kind, evidence, now()]);
      if (!row) return unavailable();
      if (!isDeepStrictEqual(row.evidence, { ...evidence, state: 'claimed' })) throw Error('TOONFLOW_RECOVERY_QA_SESSION_READBACK_FAILED');
      return { status: 'claimed', binding: row.evidence.binding, approval: row.evidence.approval };
    });
  }

  async function revalidate(pin) {
    return withCurrentSession(pin, 'claimed', (_client, { binding, approval }) => ({ status: 'current', binding, approval }));
  }

  async function readKnownResult(pin, envelope) {
    const sha = createHash('sha256').update(JSON.stringify({ body: envelope.body, signature: envelope.signature })).digest('hex');
    const { rows } = await pool.query(`
      SELECT saved.id, saved.evidence FROM action_receipts session
      JOIN action_receipts saved ON saved.action_id=session.action_id
      WHERE session.id=$1 AND session.kind=$2 AND session.evidence#>>'{approval,session_id}'=$3
        AND session.evidence->>'state'='claimed' AND saved.kind=$4
        AND saved.evidence->>'qa_session_id'=$3 AND saved.evidence->>'authorization_id'=$1::uuid::text
        AND saved.evidence->>'signed_acceptance_sha256'=$5 LIMIT 2`,
    [pin.authorization_id, kind, pin.session_id, TOONFLOW_RECOVERY_RESERVATION_KIND, sha]);
    const [row] = rows;
    if (rows.length !== 1 || row.evidence.recovery_run_id !== row.id || row.evidence.authorized_actor !== operator) return null;
    return { status: 'reserved', receipt_id: row.id, recovery_run_id: row.id, ...pin };
  }

  async function result(input) {
    if (!enabled) return unavailable();
    if (!onlyFields(input, 'authorization_id,envelope,session_id') || !validPin(input)
      || !onlyFields(input.envelope, 'body,signature')) return invalid();
    if (await withWorker(() => true) !== true) return unavailable();
    const pin = { session_id: input.session_id, authorization_id: input.authorization_id };
    const known = await readKnownResult(pin, input.envelope);
    if (known) return known;
    const evidence = await matchingEvidence(pool, pin, 'claimed');
    if (!evidence) return unavailable();
    const signed = readToonflowRecoveryQaProof(input.envelope, evidence.binding, publicKey, now());
    if (!signed || !isDeepStrictEqual(signed.approval, evidence.approval)) return unavailable();
    const reserved = await reserveToonflowShippingRecovery(pool, evidence.request, input.envelope, {
      ...services, publicKey, now, verifyRoute: verifyLockedToonflowRecoveryRoute, protectReservation: withWorker,
      async authorization({ client, sessionId }) {
        const current = await matchingEvidence(client, pin, 'claimed');
        return sessionId === pin.session_id && isDeepStrictEqual(current, evidence)
          ? { authorization_id: pin.authorization_id, actor: operator } : null;
      },
    });
    return reserved.status === 'reserved' ? { ...reserved, ...pin } : reserved;
  }

  return { open, consume, revalidate, result };
}
