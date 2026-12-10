import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyIndependentE2EClaims } from './poteto-independent-e2e.js';
import { TOONFLOW_RECOVERY_RESERVATION_KIND, withUnreservedToonflowRecovery } from './toonflow-recovery-lock.js';
import { inspectToonflowRecoveryCandidate, sameToonflowRecoveryRows } from './toonflow-recovery-preflight.js';
import {
  buildToonflowRecoveryQaBinding, readToonflowRecoveryQaProof, validToonflowRecoveryQaId,
} from './toonflow-recovery-qa-proof.js';
import { isToonflowRecoveryRequest } from './toonflow-recovery-identity.js';

const blocked = code => ({ status: 'blocked', code });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function writeReservation(client, identity, evidence) {
  // Share the UUID with the receipt primary key, so every reservation gets a
  // distinct run identity without creating or starting a task_runs row.
  const id = randomUUID();
  const kind = TOONFLOW_RECOVERY_RESERVATION_KIND;
  const { task_id: taskId, url } = identity;
  const stored = { ...evidence, recovery_run_id: id };
  const { rowCount } = await client.query(`
    INSERT INTO action_receipts (id, action_id, kind, target, receipt_status, evidence)
    SELECT $1, $2, $3, $4, 'pending', $5
    WHERE NOT EXISTS (SELECT 1 FROM task_runs WHERE run_id=$1::uuid::text)`, [id, taskId, kind, url, stored]);
  const { rows: [readback] } = await client.query(`
    SELECT action_id, target, receipt_status, evidence FROM action_receipts WHERE id=$1 AND kind=$2`, [id, kind]);
  if (rowCount !== 1 || readback?.action_id !== taskId || readback.target !== url || readback.receipt_status !== 'pending'
    || !isDeepStrictEqual(readback.evidence, stored)) throw Error('TOONFLOW_RECOVERY_RESERVATION_READBACK_FAILED');
  return { status: 'reserved', receipt_id: id, recovery_run_id: id };
}

// Deployment intentionally has no caller or default authorization/route
// implementation. The service only records a pending reservation. Its trusted
// caller must supply protected authorization, a locked routing check and the
// configured independent QA public key before considering an actual restart.
export async function reserveToonflowShippingRecovery(pool, rawRequest, rawEnvelope, {
  authorization, verifyRoute, publicKey, inspectRun, verifyPull, readGitHub, now = Date.now, protectReservation = operation => operation(pool),
} = {}) {
  if (!isToonflowRecoveryRequest(rawRequest)) return blocked('TOONFLOW_RECOVERY_REQUEST_INVALID');
  if (typeof authorization !== 'function' || typeof verifyRoute !== 'function' || !publicKey) {
    return blocked('TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE');
  }
  const request = { ...rawRequest };
  const envelope = rawEnvelope && { body: rawEnvelope.body, signature: rawEnvelope.signature };
  if (!envelope?.body || !envelope.signature) return blocked('TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED');
  const candidate = await inspectToonflowRecoveryCandidate(pool, request, { inspectRun, verifyPull, readGitHub });
  if (candidate.status !== 'candidate_verified') return candidate;
  const { original, identity, scope } = candidate;
  const binding = buildToonflowRecoveryQaBinding({
    task: original.task, identity, scope, routeId: original.task.payload.routing_receipt_id,
  }, request);
  const signed = readToonflowRecoveryQaProof(envelope, binding, publicKey, now());
  const proof = verifyIndependentE2EClaims(original.task, identity, signed?.claims, identity.frozen_pending_criteria);
  if (proof?.verdict !== 'PASS') return blocked('TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED');

  return protectReservation(db => withUnreservedToonflowRecovery(db, request, async ({ client, task, oldRun }) => {
    if (!sameToonflowRecoveryRows(original, { task, oldRun })) {
      return blocked('TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED');
    }
    const route = await verifyRoute({ client, task: structuredClone(task), oldRun: structuredClone(oldRun), identity });
    if (!validToonflowRecoveryQaId(route) || route !== task.payload.routing_receipt_id) return blocked('TOONFLOW_RECOVERY_ROUTE_REQUIRED');
    const grant = await authorization({
      client,
      task: structuredClone(task), oldRun: structuredClone(oldRun), identity,
      routingReceiptId: route, qaRunId: proof.qa_run_id, sessionId: signed.approval.session_id,
    });
    if (!validToonflowRecoveryQaId(grant?.authorization_id) || grant.authorization_id !== signed.approval.authorization_id
      || grant.actor !== signed.approval.actor || now() >= signed.approval.expires_at) {
      return blocked('TOONFLOW_RECOVERY_AUTHORIZATION_REQUIRED');
    }
    return writeReservation(client, identity, {
      schema_version: 'toonflow-shipping-recovery-reservation/v1',
      task_id: task.id, original_run_id: oldRun.run_id, repository_branch: identity.branch,
      repo: identity.repo, pr: identity.pr, old_base: identity.old_base, old_head: identity.old_head,
      base: identity.base, head: identity.head, actor: identity.actor, routing_receipt_id: route,
      authorization_id: grant.authorization_id, authorized_actor: grant.actor, qa_run_id: proof.qa_run_id,
      qa_session_id: signed.approval.session_id,
      signed_acceptance_sha256: digest(envelope), paths: scope.paths,
      frozen_evidence_sha256: binding.frozen_evidence_sha256,
    });
  }));
}
