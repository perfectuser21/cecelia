import { isDeepStrictEqual } from 'node:util';
import { isToonflowRecoveryRequest } from '../../src/lib/toonflow-shipping-recovery.js';
import {
  signToonflowRecoveryQaProof, TOONFLOW_RECOVERY_QA_MAX_MS, validToonflowRecoveryQaActor,
  validToonflowRecoveryQaId, validToonflowRecoveryQaWorker,
} from '../../src/lib/toonflow-recovery-qa-proof.js';
import { collectToonflowRecoveryQaClaims } from './poteto-qa-issuer.mjs';

const routeRoot = '/api/brain/internal/coding-merge/toonflow-recovery/';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const digest = /^[a-f0-9]{64}$/;
const sha = /^[a-f0-9]{40}$/;
const branch = /^cp-[a-z0-9][a-z0-9_-]{0,119}$/;
const playbook = /^[a-z][a-z0-9-]{0,63}$/;

function recoveryEndpoint(brainUrl) {
  try {
    const url = new URL(brainUrl);
    if (!url.username && !url.password && (url.protocol === 'https:'
      || (url.protocol === 'http:' && loopbackHosts.has(url.hostname)))) return url;
  } catch {}
  throw Error('poteto_qa_recovery_config_invalid');
}

function validBinding(binding) {
  if (!binding || typeof binding !== 'object') return false;
  const { task_id, run_id, repo, pr, base, head, next_base, next_head } = binding;
  return isToonflowRecoveryRequest({ task_id, run_id, repo, pr, base, head, next_base, next_head })
    && validToonflowRecoveryQaId(binding.routing_receipt_id) && branch.test(binding.branch ?? '')
    && validToonflowRecoveryQaActor(binding.actor) && playbook.test(binding.playbook ?? '')
    && sha.test(binding.source_revision ?? '') && typeof binding.intent === 'string' && Boolean(binding.intent.trim())
    && digest.test(binding.frozen_evidence_sha256 ?? '') && digest.test(binding.change_scope_sha256 ?? '')
    && Array.isArray(binding.acceptance) && binding.acceptance.length > 0
    && new Set(binding.acceptance).size === binding.acceptance.length
    && binding.acceptance.every(item => typeof item === 'string' && item.trim().length > 0)
    && Array.isArray(binding.stage_pending)
    && new Set(binding.stage_pending).size === binding.stage_pending.length
    && binding.stage_pending.every(item => binding.acceptance.includes(item));
}

function checkedSession(result, status, permit, actor, time) {
  const { approval, binding } = result ?? {};
  if (result?.status !== status || !validBinding(binding) || !validToonflowRecoveryQaWorker(approval?.worker)
    || approval.worker.qa_actor !== actor || binding.actor === actor
    || approval.session_id !== permit.session_id || approval.authorization_id !== permit.authorization_id
    || !validToonflowRecoveryQaActor(approval.actor) || !Number.isSafeInteger(time)
    || !Number.isSafeInteger(approval.issued_at) || !Number.isSafeInteger(approval.expires_at)
    || approval.issued_at > time || approval.expires_at <= time
    || approval.expires_at - approval.issued_at > TOONFLOW_RECOVERY_QA_MAX_MS) {
    throw Error('poteto_qa_recovery_session_unconfirmed');
  }
  return { approval, binding };
}

export async function runManagedToonflowRecoveryQa(pin, {
  brainUrl, workerToken, actor, signingKey, runRevision, fetchFn = globalThis.fetch, now = Date.now,
}) {
  if (pin?.phase !== 'recovery-preflight' || Object.keys(pin).sort().join(',') !== 'authorization_id,phase,session_id'
    || !validToonflowRecoveryQaId(pin.session_id) || !validToonflowRecoveryQaId(pin.authorization_id)) {
    throw Error('poteto_qa_recovery_pin_invalid');
  }
  const brain = recoveryEndpoint(brainUrl);
  if (typeof workerToken !== 'string' || !/^[A-Za-z0-9._~+/-]{32,4096}={0,2}$/.test(workerToken)
    || !validToonflowRecoveryQaActor(actor) || signingKey?.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519'
    || typeof runRevision !== 'function' || typeof fetchFn !== 'function') throw Error('poteto_qa_recovery_config_invalid');
  const permit = { session_id: pin.session_id, authorization_id: pin.authorization_id };

  const call = async (action, body) => {
    const response = await fetchFn(new URL(routeRoot + action, brain), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
      headers: { authorization: `Bearer ${workerToken}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw Error('poteto_qa_recovery_request_rejected');
    return response.json();
  };
  const session = checkedSession(await call('consume', permit), 'claimed', permit, actor, now());
  const { binding, approval } = session;
  const claims = await collectToonflowRecoveryQaClaims(binding, {
    qaActor: actor,
    runRevision: request => {
      if (now() >= approval.expires_at) throw Error('poteto_qa_recovery_session_unconfirmed');
      return runRevision(request);
    },
    readCurrent: async () => {
      const current = checkedSession(await call('revalidate', permit), 'current', permit, actor, now());
      if (!isDeepStrictEqual(current, session)) throw Error('poteto_qa_recovery_session_unconfirmed');
    },
  });
  if (claims.verdict !== 'PASS' || now() >= approval.expires_at) throw Error('poteto_qa_recovery_session_unconfirmed');
  const envelope = signToonflowRecoveryQaProof({ binding, approval, claims }, signingKey);
  if (!envelope) throw Error('poteto_qa_recovery_proof_unconfirmed');
  const result = await call('result', { ...permit, envelope });
  const { receipt_id, recovery_run_id } = result ?? {};
  if (result?.status !== 'reserved' || result.session_id !== permit.session_id || result.authorization_id !== permit.authorization_id
    || !validToonflowRecoveryQaId(receipt_id) || recovery_run_id !== receipt_id || recovery_run_id === binding.run_id) {
    throw Error('poteto_qa_recovery_reservation_unconfirmed');
  }
  return { status: 'reserved', ...permit, receipt_id, recovery_run_id };
}
