import { createHash, randomUUID, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { eligibleQaStageCriteria, judgeQaStage } from './poteto-qa-stage-review.mjs';
import { stageDecisionJournalSchema } from './poteto-qa-stage-decision.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const checksum = /^[a-f0-9]{64}$/u;
const recoverable = error => ['qa_stage_submit_unavailable', 'qa_stage_submit_registration_unconfirmed',
  'poteto_qa_stage_registration_unconfirmed'].includes(error?.message);

export function collectStageMaterials({ identity, acceptance }, readCase) {
  return acceptance.flatMap(criterion => {
    const key = { repo: identity.repo, task_id: identity.task_id, criterion, candidate_revision: identity.head };
    const registered = readCase(key);
    const pin = registered?.case_pin;
    if (pin?.kind !== 'sha256' || !checksum.test(pin.value)
      || Object.entries(key).some(([name, value]) => registered[name] !== value)) return [];
    return [{ criterion, sha256: pin.value }];
  });
}

function signedRequest(body, key) {
  const bytes = Buffer.from(JSON.stringify(body));
  return { envelope: { body: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') },
    receipt_sha256: digest(bytes) };
}

async function submitDecision({ envelope, receipt_sha256: submitted }, context, { submit, journal }, claim) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let receipt;
    try { receipt = await submit(envelope); }
    catch (error) { if (!recoverable(error)) throw error; }
    const readback = journal.read(context);
    const confirmed = claim ? readback?.claim?.receipt_sha256 === submitted
      : readback?.decision?.receipt_sha256 === submitted;
    if (!claim && confirmed) return readback;
    if (claim && readback?.state === 'in_progress'
      && (!confirmed || receipt?.receipt_sha256 === submitted)) return readback;
    if (claim && readback?.state === 'decided'
      && isDeepStrictEqual(readback.decision.materials, claim.materials)) return readback;
  }
  if (claim) {
    const held = journal.confirmOwnedClaim(context, submitted);
    if (held) return held;
  }
  throw Error('qa_stage_submit_registration_unconfirmed');
}

function approvedStage(context, decision, readCase) {
  if (!decision?.pending_criteria.length) return null;
  const eligible = eligibleQaStageCriteria(context, readCase);
  if (!decision.pending_criteria.every(criterion => eligible.includes(criterion))) return null;
  return { receipt_sha256: decision.receipt_sha256, pending_criteria: decision.pending_criteria };
}

export function readApplicableStage(context, { readCase, journal, readStageApproval }) {
  if (!context.stagePending.length) return null;
  const current = Number.isFinite(Date.parse(context.candidateRecordedAt)) ? journal.read(context) : null;
  return approvedStage(context, current ? current.decision : readStageApproval(context), readCase);
}

export async function sampleProtectedStage(context, options) {
  const { reviewer, reviewKey, intent, runJudge, readCase, journal, readStageApproval,
    allowInitialEmpty = false, now = Date.now, outbox } = options;
  const { identity, developmentActor, developmentRunId } = context;
  if (reviewer === developmentActor || reviewKey?.asymmetricKeyType !== 'ed25519') {
    throw Error('poteto_qa_stage_reviewer_invalid');
  }
  if (!Number.isFinite(Date.parse(context.candidateRecordedAt))) return null;
  const previous = journal.read(context);
  if (previous?.state === 'in_progress') {
    const saved = outbox.read(context, previous.claim);
    if (!saved) return null;
    const confirmed = await submitDecision(saved, context, options);
    return approvedStage(context, confirmed.decision, readCase);
  }
  const historical = previous?.decision ?? readStageApproval(context);
  const stillApplicable = approvedStage(context, historical, readCase);
  if (stillApplicable) return stillApplicable;
  const materials = collectStageMaterials(context, readCase);
  if ((!materials.length && !allowInitialEmpty) || !eligibleQaStageCriteria(context, readCase).length) return null;
  if (previous && isDeepStrictEqual(previous.decision.materials, materials)) return null;

  outbox.ready();
  const common = { schema_version: stageDecisionJournalSchema, ...identity,
    development_actor: developmentActor, development_run_id: developmentRunId,
    reviewer, claim_id: randomUUID(), materials, previous_receipt_sha256: previous?.decision?.receipt_sha256 ?? null };
  const claim = { ...common, action: 'claim', issued_at: new Date(now()).toISOString() };
  const reserved = await submitDecision(signedRequest(claim, reviewKey), context, options, claim);
  if (reserved?.state === 'decided') return approvedStage(context, reserved.decision, readCase);
  if (reserved?.claim?.claim_id !== common.claim_id) return null;
  const prior = historical ? { receipt_sha256: historical.receipt_sha256,
    pending_criteria: historical.pending_criteria, materials: historical.materials ?? [] } : null;
  const decision = await judgeQaStage(context, { intent, runJudge, readCase, materials, previous: prior });
  if (!decision) return null;
  const completed = { ...common, ...decision, action: 'complete', issued_at: new Date(now()).toISOString() };
  const saved = outbox.save(context, reserved.claim, signedRequest(completed, reviewKey).envelope);
  const confirmed = await submitDecision(saved, context, options);
  return approvedStage(context, confirmed.decision, readCase);
}
