import { createHash, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readSignedIndependentBody } from './poteto-independent-e2e.js';
import { canonicalJson } from './step-probe-spec.js';
import { isToonflowRecoveryRequest } from './toonflow-shipping-recovery.js';

const { TOONFLOW } = managedRepositories;
const purpose = 'toonflow-shipping-recovery-qa/v1';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
export const TOONFLOW_RECOVERY_QA_MAX_MS = 10 * 60_000;
export const validToonflowRecoveryQaId = value => typeof value === 'string' && uuid.test(value);
export const validToonflowRecoveryQaActor = value => typeof value === 'string' && value.length <= 200
  && value.trim().length > 0 && value === value.trim();
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

export function validToonflowRecoveryQaWorker(worker) {
  return worker?.machine_id === 'us-mac-m4' && Object.keys(worker).sort().join(',') === 'account_id,machine_id,profile_id,qa_actor'
    && worker.account_id === 'team6'
    && worker.profile_id === TOONFLOW.qaProfile && validToonflowRecoveryQaActor(worker.qa_actor);
}

export function buildToonflowRecoveryQaBinding(context, request) {
  if (!isToonflowRecoveryRequest(request)) return null;
  const { task, identity, scope, routeId } = context ?? {};
  if (identity?.status !== 'identity_verified' || scope?.status !== 'change_scope_verified'
    || !isDeepStrictEqual(scope.identity, identity) || !Array.isArray(scope.paths) || scope.paths.length === 0
    || identity.task_id !== request.task_id || identity.run_id !== request.run_id
    || identity.repo !== request.repo || identity.pr !== request.pr || identity.head !== request.next_head
    || identity.base !== request.next_base || identity.old_head !== request.head || identity.old_base !== request.base
    || !validToonflowRecoveryQaActor(identity.actor) || !/^cp-[a-z0-9][a-z0-9_-]{0,119}$/.test(identity.branch ?? '')
    || identity.url !== `https://github.com/${request.repo}/pull/${request.pr}`) return null;
  if (task?.id !== request.task_id || task.status !== 'failed' || task.payload?.current_run_id !== request.run_id
    || !validToonflowRecoveryQaId(routeId) || task.payload.routing_receipt_id !== routeId) return null;
  const { coding_pathway_selection: selection, coding_pathway_prep_prd: prep, ship_candidate: candidate } = task.result ?? {};
  if (prep?.task_id !== request.task_id || prep.run_id !== request.run_id || prep.actor !== identity.actor
    || candidate?.actor !== identity.actor || candidate.repo !== request.repo || candidate.pr_number !== request.pr
    || candidate.head_sha !== request.head || candidate.pr_url !== identity.url
    || (selection?.actor ?? selection?.executor?.actor) !== identity.actor || typeof selection.intent !== 'string' || typeof selection.playbook !== 'string'
    || typeof selection.source_revision !== 'string' || !sha.test(selection.source_revision)
    || !Array.isArray(selection.acceptance) || selection.acceptance.length === 0
    || !selection.acceptance.every(item => typeof item === 'string' && item.trim().length > 0)
    || !Array.isArray(identity.frozen_pending_criteria)
    || !identity.frozen_pending_criteria.every(item => selection.acceptance.includes(item))) return null;
  return {
    ...request, branch: identity.branch, actor: identity.actor,
    routing_receipt_id: routeId, playbook: selection.playbook, source_revision: selection.source_revision, intent: selection.intent,
    acceptance: [...selection.acceptance], stage_pending: [...identity.frozen_pending_criteria],
    frozen_evidence_sha256: digest([selection, prep]), change_scope_sha256: digest(scope.paths),
  };
}

function validApproval(approval, now) {
  return validToonflowRecoveryQaId(approval?.session_id) && validToonflowRecoveryQaId(approval.authorization_id)
    && validToonflowRecoveryQaActor(approval.actor) && validToonflowRecoveryQaWorker(approval.worker)
    && Number.isSafeInteger(approval.issued_at) && Number.isSafeInteger(approval.expires_at)
    && approval.issued_at <= now && now < approval.expires_at
    && approval.expires_at - approval.issued_at <= TOONFLOW_RECOVERY_QA_MAX_MS;
}

// Recovery signs the purpose and claims together. There is no inner standard
// independent signature that could be extracted and submitted for merge.
export function signToonflowRecoveryQaProof({ binding, approval, claims }, signingKey) {
  if (!binding || signingKey?.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519') return null;
  const raw = Buffer.from(JSON.stringify({ schema_version: purpose, binding, approval, claims }));
  const body = raw.toString('base64url');
  if (body.length > 65536) return null;
  return { body, signature: sign(null, raw, signingKey).toString('base64url') };
}

export function readToonflowRecoveryQaProof(envelope, binding, publicKey, now) {
  const proof = readSignedIndependentBody(envelope, publicKey);
  if (proof?.schema_version !== purpose || !binding || !isDeepStrictEqual(proof.binding, binding)
    || !Number.isSafeInteger(now) || !validApproval(proof.approval, now)
    || proof.approval.worker.qa_actor === binding.actor
    || proof.claims?.qa_actor !== proof.approval.worker.qa_actor) return null;
  return { approval: proof.approval, claims: proof.claims };
}
