import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyIndependentE2EClaims } from './poteto-independent-e2e.js';
import { isToonflowRecoveryRequest } from './toonflow-recovery-identity.js';
import {
  buildToonflowRecoveryQaBinding, signToonflowRecoveryQaProof, TOONFLOW_RECOVERY_QA_MAX_MS,
  validToonflowRecoveryQaActor, validToonflowRecoveryQaId, validToonflowRecoveryQaWorker,
} from './toonflow-recovery-qa-proof.js';

const unavailable = () => ({ status: 'blocked', code: 'TOONFLOW_RECOVERY_QA_SESSION_UNAVAILABLE' });

// Local root-host worker primitive with no registered entry point. The
// callbacks enforce actual connection identity, operator grant and fresh
// read-only resolution in the future adapter. Memory is process-scoped.
export function createToonflowRecoveryQaSessions({
  worker, signingKey, resolveVerifiedContext, authorize, runQa, now = Date.now, ttlMs = TOONFLOW_RECOVERY_QA_MAX_MS,
} = {}) {
  const enabled = validToonflowRecoveryQaWorker(worker) && signingKey?.type === 'private'
    && signingKey.asymmetricKeyType === 'ed25519' && Number.isSafeInteger(ttlMs)
    && ttlMs > 0 && ttlMs <= TOONFLOW_RECOVERY_QA_MAX_MS
    && [resolveVerifiedContext, authorize, runQa, now].every(callback => typeof callback === 'function');
  const pinnedWorker = enabled ? { ...worker } : null;
  const sessions = new Map();

  async function fresh(request, authorizationId) {
    const context = await resolveVerifiedContext({ ...request });
    const binding = buildToonflowRecoveryQaBinding(context, request);
    if (!binding || binding.actor === pinnedWorker.qa_actor) return null;
    const grant = await authorize({ authorizationId, binding: structuredClone(binding), worker: { ...pinnedWorker } });
    const time = now();
    if (!Number.isSafeInteger(time) || grant?.authorization_id !== authorizationId || !validToonflowRecoveryQaActor(grant.actor)
      || !Number.isSafeInteger(grant.expires_at) || grant.expires_at <= time
      || grant.expires_at - time > TOONFLOW_RECOVERY_QA_MAX_MS) return null;
    const { authorization_id, actor, expires_at } = grant;
    return { context, binding, grant: { authorization_id, actor, expires_at } };
  }

  async function create(request, authorizationId, caller) {
    if (!enabled || !isDeepStrictEqual(caller, pinnedWorker)
      || !validToonflowRecoveryQaId(authorizationId) || !isToonflowRecoveryRequest(request)) return unavailable();
    try {
      const fixed = { ...request };
      const observed = await fresh(fixed, authorizationId);
      if (!observed) return unavailable();
      const issuedAt = now();
      for (const [id, existing] of sessions) {
        if (existing.grant.expires_at <= issuedAt) sessions.delete(id);
      }
      if (sessions.size >= 64 || [...sessions.values()].some(existing =>
        existing.request.task_id === fixed.task_id || existing.grant.authorization_id === authorizationId)) return unavailable();
      const sessionId = randomUUID();
      const expiresAt = Math.min(issuedAt + ttlMs, observed.grant.expires_at);
      sessions.set(sessionId, { request: fixed, binding: observed.binding, grant: observed.grant, issuedAt, expiresAt, used: false });
      return { status: 'ready', session_id: sessionId, expires_at: expiresAt };
    } catch {
      return unavailable();
    }
  }

  async function consume(sessionId, caller) {
    if (!enabled || !isDeepStrictEqual(caller, pinnedWorker) || !validToonflowRecoveryQaId(sessionId)) return unavailable();
    const stored = sessions.get(sessionId);
    if (!stored || stored.used || now() >= stored.expiresAt) return unavailable();
    stored.used = true;

    async function reread() {
      if (now() >= stored.expiresAt) return null;
      const current = await fresh(stored.request, stored.grant.authorization_id);
      if (!current || !isDeepStrictEqual(current.binding, stored.binding)
        || !isDeepStrictEqual(current.grant, stored.grant) || now() >= stored.expiresAt) return null;
      return current;
    }

    try {
      if (!await reread()) return unavailable();
      const claims = await runQa(structuredClone(stored.binding));
      const final = await reread();
      if (!final || claims?.qa_actor !== pinnedWorker.qa_actor
        || verifyIndependentE2EClaims(final.context.task, final.context.identity, claims, stored.binding.stage_pending)?.verdict !== 'PASS') {
        return unavailable();
      }
      const approval = { session_id: sessionId, authorization_id: stored.grant.authorization_id, actor: stored.grant.actor,
        worker: { ...pinnedWorker }, issued_at: stored.issuedAt, expires_at: stored.expiresAt };
      const envelope = signToonflowRecoveryQaProof({ binding: stored.binding, approval, claims }, signingKey);
      return envelope ? { status: 'signed', envelope } : unavailable();
    } catch {
      return unavailable();
    }
  }

  return { create, consume };
}
