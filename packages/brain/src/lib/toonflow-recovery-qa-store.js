import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withUnreservedToonflowRecovery } from './toonflow-recovery-lock.js';
import {
  inspectToonflowRecoveryCandidate, readVerifiedToonflowRecoveryQaContext, sameToonflowRecoveryRows,
} from './toonflow-recovery-preflight.js';
import {
  buildToonflowRecoveryQaBinding, readToonflowRecoveryQaProof, TOONFLOW_RECOVERY_QA_MAX_MS,
  validToonflowRecoveryQaActor, validToonflowRecoveryQaId, validToonflowRecoveryQaWorker,
} from './toonflow-recovery-qa-proof.js';
import { reserveToonflowShippingRecovery } from './toonflow-recovery-reservation.js';
import { verifyLockedToonflowRecoveryRoute } from './toonflow-recovery-route.js';
import { isToonflowRecoveryRequest } from './toonflow-shipping-recovery.js';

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
  operator, worker, publicKey, verifyWorker, ttlMs = TOONFLOW_RECOVERY_QA_MAX_MS, now = Date.now,
  ...services
} = {}) {
  const enabled = validToonflowRecoveryQaActor(operator) && validToonflowRecoveryQaWorker(worker)
    && publicKey && typeof verifyWorker === 'function' && Number.isSafeInteger(ttlMs)
    && ttlMs > 0 && ttlMs <= TOONFLOW_RECOVERY_QA_MAX_MS;
  const workerPin = enabled ? { ...worker } : null;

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
    if (!await verifyWorker(workerPin)) return unavailable();
    const { authorization_id: authorizationId } = input;
    const request = { ...input.request };
    const observed = await inspectToonflowRecoveryCandidate(pool, request, services);
    if (observed.status !== 'candidate_verified') return observed;
    return withUnreservedToonflowRecovery(pool, request, async locked => {
      if (!sameToonflowRecoveryRows(observed.original, locked)) return unavailable();
      const { identity, scope } = observed;
      const routeId = await verifyLockedToonflowRecoveryRoute({ ...locked, identity });
      const binding = buildToonflowRecoveryQaBinding({ task: locked.task, identity, scope, routeId }, request);
      if (!binding || binding.actor === workerPin.qa_actor) return unavailable();
      const issuedAt = now();
      const { rowCount: active } = await locked.client.query(`
        SELECT 1 FROM action_receipts WHERE action_id=$1 AND kind=$2 AND receipt_status='pending'
          AND evidence#>'{approval,expires_at}' > to_jsonb($3::bigint) LIMIT 1`, [request.task_id, kind, issuedAt]);
      if (active || !Number.isSafeInteger(issuedAt)) return unavailable();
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
    });
  }

  async function verifyCurrent(pin, state) {
    if (!enabled) return unavailable();
    if (!onlyFields(pin, 'authorization_id,session_id') || !validPin(pin)) return invalid();
    if (!await verifyWorker(workerPin)) return unavailable();
    const evidence = await matchingEvidence(pool, pin, state);
    if (!evidence) return unavailable();
    const context = await readVerifiedToonflowRecoveryQaContext(pool, evidence.request, services);
    const current = buildToonflowRecoveryQaBinding(context, evidence.request);
    if (!isDeepStrictEqual(current, evidence.binding) || evidence.approval.expires_at <= now()) return unavailable();
    return { status: 'current', evidence };
  }

  async function consume(pin) {
    const checked = await verifyCurrent(pin, 'ready');
    if (checked.status !== 'current') return checked;
    const { evidence } = checked;
    const { rows: [row] } = await pool.query(`
      UPDATE action_receipts SET evidence=jsonb_set(evidence,'{state}','"claimed"'),updated_at=NOW()
      WHERE id=$1 AND kind=$2 AND receipt_status='pending' AND evidence=$3
        AND evidence#>'{approval,expires_at}' > to_jsonb($4::bigint)
      RETURNING evidence`, [pin.authorization_id, kind, evidence, now()]);
    if (!row) return unavailable();
    if (!isDeepStrictEqual(row.evidence, { ...evidence, state: 'claimed' })) throw Error('TOONFLOW_RECOVERY_QA_SESSION_READBACK_FAILED');
    return { status: 'claimed', binding: row.evidence.binding, approval: row.evidence.approval };
  }

  async function revalidate(pin) {
    const checked = await verifyCurrent(pin, 'claimed');
    if (checked.status !== 'current') return checked;
    const { binding, approval } = checked.evidence;
    return { status: 'current', binding, approval };
  }

  async function result(input) {
    if (!enabled) return unavailable();
    if (!onlyFields(input, 'authorization_id,envelope,session_id') || !validPin(input)
      || !onlyFields(input.envelope, 'body,signature')) return invalid();
    if (!await verifyWorker(workerPin)) return unavailable();
    const pin = { session_id: input.session_id, authorization_id: input.authorization_id };
    const evidence = await matchingEvidence(pool, pin, 'claimed');
    if (!evidence) return unavailable();
    const signed = readToonflowRecoveryQaProof(input.envelope, evidence.binding, publicKey, now());
    if (!signed || !isDeepStrictEqual(signed.approval, evidence.approval)) return unavailable();
    const reserved = await reserveToonflowShippingRecovery(pool, evidence.request, input.envelope, {
      ...services, publicKey, now, verifyRoute: verifyLockedToonflowRecoveryRoute,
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
