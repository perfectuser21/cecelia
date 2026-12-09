import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyGitHubCandidate } from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { verifyToonflowRecoveryChangeScope } from './toonflow-recovery-change-scope.js';
import {
  hasToonflowRecoveryReservation, readToonflowRecoveryOriginal, TOONFLOW_RECOVERY_RESERVATION_KIND, withUnreservedToonflowRecovery,
} from './toonflow-recovery-lock.js';
import { isToonflowRecoveryRequest, verifyToonflowShippingRecovery } from './toonflow-shipping-recovery.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validId = value => typeof value === 'string' && UUID.test(value);
const blocked = code => ({ status: 'blocked', code });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function checkFrozenAcceptance(task, identity, envelope, publicKey) {
  // The frozen candidate still points to the old head until a separate,
  // protected restart. The new signature binds the same development run.
  return readIndependentE2E({
    ...task,
    result: { ...task.result, independent_e2e: envelope },
  }, identity, publicKey, identity.frozen_pending_criteria);
}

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
  authorization, verifyRoute, publicKey, inspectRun, verifyPull = verifyGitHubCandidate, readGitHub,
} = {}) {
  if (!isToonflowRecoveryRequest(rawRequest)) return blocked('TOONFLOW_RECOVERY_REQUEST_INVALID');
  if (typeof authorization !== 'function' || typeof verifyRoute !== 'function' || !publicKey) {
    return blocked('TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE');
  }
  const request = { ...rawRequest };
  const envelope = rawEnvelope && { body: rawEnvelope.body, signature: rawEnvelope.signature };
  if (!envelope?.body || !envelope.signature) return blocked('TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED');
  const original = await readToonflowRecoveryOriginal(pool, request);
  if (!original) return blocked('TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED');
  const alreadyReserved = await hasToonflowRecoveryReservation(pool, request.task_id);
  if (alreadyReserved) return blocked('TOONFLOW_RECOVERY_ALREADY_RESERVED');

  const identity = await verifyToonflowShippingRecovery({ pool, request, ...original, alreadyReserved },
    { inspectRun, verifyPull, readGitHub });
  if (identity.status !== 'identity_verified') return identity;
  Object.freeze(identity.frozen_pending_criteria);
  Object.freeze(identity);
  const proof = checkFrozenAcceptance(original.task, identity, envelope, publicKey);
  if (proof?.verdict !== 'PASS') return blocked('TOONFLOW_RECOVERY_ACCEPTANCE_REQUIRED');
  const scope = await verifyToonflowRecoveryChangeScope(identity, { readGitHub });
  if (scope.status !== 'change_scope_verified') return scope;
  try {
    const { repo, pr, base, head, url, branch } = identity;
    if (!await verifyPull({ repo, pr, head, url }, base, branch)) return blocked('TOONFLOW_RECOVERY_GITHUB_MISMATCH');
  } catch {
    return blocked('TOONFLOW_RECOVERY_AUTHORITY_UNAVAILABLE');
  }

  return withUnreservedToonflowRecovery(pool, request, async ({ client, task, oldRun }) => {
    if (task.recovery_version !== original.task.recovery_version || oldRun.recovery_version !== original.oldRun.recovery_version) {
      return blocked('TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED');
    }
    const route = await verifyRoute({ client, task: structuredClone(task), oldRun: structuredClone(oldRun), identity });
    if (!validId(route) || route !== task.payload.routing_receipt_id) return blocked('TOONFLOW_RECOVERY_ROUTE_REQUIRED');
    const grant = await authorization({
      task: structuredClone(task), oldRun: structuredClone(oldRun), identity,
      routingReceiptId: route, qaRunId: proof.qa_run_id,
    });
    if (!validId(grant?.authorization_id) || typeof grant.actor !== 'string' || !grant.actor.trim() || grant.actor.length > 200) {
      return blocked('TOONFLOW_RECOVERY_AUTHORIZATION_REQUIRED');
    }
    return writeReservation(client, identity, {
      schema_version: 'toonflow-shipping-recovery-reservation/v1',
      task_id: task.id, original_run_id: oldRun.run_id, repository_branch: identity.branch,
      repo: identity.repo, pr: identity.pr, old_base: identity.old_base, old_head: identity.old_head,
      base: identity.base, head: identity.head, actor: identity.actor, routing_receipt_id: route,
      authorization_id: grant.authorization_id, authorized_actor: grant.actor, qa_run_id: proof.qa_run_id,
      signed_acceptance_sha256: digest(envelope), paths: scope.paths,
      frozen_evidence_sha256: digest([task.result.coding_pathway_selection, task.result.coding_pathway_prep_prd]),
    });
  });
}
