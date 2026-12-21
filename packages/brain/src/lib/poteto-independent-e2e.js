import { isDeepStrictEqual } from 'node:util';
import { mixedPlan } from '../../scripts/fleet-worker/poteto-qa-mixed-plan.mjs';
import {validateF1Evidence} from '../f1-authority-evidence/evidence.js';
import { createPublicKey, verify } from 'node:crypto';
import { readTaskCodingSelection } from './coding-pathway-completion.js';

const digest = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const encoding = /^[A-Za-z0-9_-]+$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => typeof value === 'string' && digest.test(value);
const caseId = /^[a-z][a-z0-9-]{0,63}$/;
const caseBinding = value => (value?.case_id === null || caseId.test(value?.case_id ?? ''))
  && value?.case_pin?.kind === 'sha256' && hash(value.case_pin.value);
const run = value => typeof value === 'string' && runId.test(value);
const output = value => text(value?.observation) && hash(value.sha256);
const nativeRun = value => run(value?.thread_id) && hash(value.events_sha256)
  && ['PASS', 'PASS+NOTES', 'FAIL'].includes(value.verdict);
export const QA_STAGE_SEAL = 'qa_stage_seal';

export function readSignedIndependentBody(envelope, publicKey) {
  if (!publicKey || typeof envelope?.body !== 'string' || envelope.body.length > 65536 || !encoding.test(envelope.body)
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86 || !encoding.test(envelope.signature)) return null;

  try {
    const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
    const body = Buffer.from(envelope.body, 'base64url');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, body, key, Buffer.from(envelope.signature, 'base64url'))) return null;
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

export function readIndependentE2E(task, identity, publicKey, stagePending = [], authority = null) {
  const proof = readSignedIndependentBody(task.result.independent_e2e, publicKey);
  return proof ? verifyIndependentE2EClaims(task, identity, proof, stagePending, authority) : null;
}

export function verifyIndependentE2EClaims(task, identity, proof, stagePending = [], authority = null) {
  if (identity.base === identity.head || proof?.schema_version !== 'poteto-independent-e2e/v1') return null;
  const selection = readTaskCodingSelection(task);
  if (!selection) return null;
  const developmentRun = task.payload?.current_run_id ?? null;
  const developmentActor = task.result.ship_candidate.actor;
  if (proof.task_id !== task.id
    || proof.repo !== identity.repo || proof.pr !== identity.pr || proof.base !== identity.base || proof.head !== identity.head
    || proof.development_run_id !== developmentRun || (developmentRun !== null && !run(developmentRun))
    || (developmentRun === null && task.payload?.mode === 'headless') || proof.development_actor !== developmentActor
    || !run(proof.qa_run_id) || proof.qa_run_id === proof.development_run_id
    || !text(proof.qa_actor) || proof.qa_actor.trim() !== proof.qa_actor || proof.qa_actor === developmentActor.trim()
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || !['PASS', 'PASS+NOTES'].includes(proof.verdict) || (proof.verdict === 'PASS+NOTES' && !text(proof.notes))
    || !nativeRun(proof.codex?.base) || !nativeRun(proof.codex?.head)
    || proof.codex.base.thread_id === proof.codex.head.thread_id || proof.codex.head.verdict !== proof.verdict
    || !Array.isArray(proof.evidence) || proof.evidence.length !== selection.acceptance.length) return null;

  const plan = mixedPlan({ identity: { ...identity, task_id: task.id }, acceptance: selection.acceptance,
    stagePending, developmentRunId: developmentRun });
  const pending = [];
  const independentlyApproved = [];
  const approvalHash = proof.stage_approval_sha256;
  if (approvalHash !== undefined && !hash(approvalHash)) return null;
  for (const [index, item] of proof.evidence.entries()) {
    if (item?.criterion !== selection.acceptance[index]) return null;
    if (item.stage_approval_sha256 !== undefined) {
      if (item.pending !== 'after_merge' || item.stage_approval_sha256 !== approvalHash) return null;
      independentlyApproved.push(item.criterion);
    }
    const mixed = item.criterion === plan?.criterion;
    if (mixed) {
      if (!item.stage_approval_sha256 || !isDeepStrictEqual(item.mixed_plan, plan)) return null;
    } else if (item.mixed_plan !== undefined) return null;
    if (item.pending === 'after_merge' && stagePending.includes(item.criterion)) {
      pending.push(item.criterion);
      if (!mixed) continue;
    } else if (item.pending !== undefined) return null;
    if (!hash(item.input_sha256) || !output(item.base) || !output(item.head)) return null;
    if (plan && item.input_sha256 !== proof.evidence[0].input_sha256) return null;
    const legacyCases = item.base.case_id === undefined && item.base.case_pin === undefined
      && item.head.case_id === undefined && item.head.case_pin === undefined;
    if (mixed && (typeof item.base.case_id !== 'string' || !isDeepStrictEqual(item.base.case_pin, item.head.case_pin))) return null;
    if (!legacyCases && (!caseBinding(item.base) || !caseBinding(item.head)
      || item.base.case_id !== item.head.case_id
      || item.base.case_pin.kind !== item.head.case_pin.kind
      || item.base.case_pin.value !== item.head.case_pin.value)) return null;
  }
  if (authority && !validateF1Evidence(proof, authority, identity)) return null;
  if (pending.length === proof.evidence.length || (approvalHash !== undefined && !independentlyApproved.length)) return null;

  return { qa_run_id: proof.qa_run_id, qa_actor: proof.qa_actor, verdict: proof.verdict,
    base: proof.base, head: proof.head, pending_criteria: pending,
    ...(plan && { mixed_plan: plan }),
    ...(approvalHash && { stage_approval_sha256: approvalHash,
      stage_approval_pending_criteria: independentlyApproved }) };
}
