import { createHash, randomUUID, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { eligibleQaStageCriteria, judgeQaStage, publishQaStage } from './poteto-qa-stage-review.mjs';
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
  return [{ body: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') }, digest(bytes)];
}

async function submitDecision(payload, context, { reviewKey, submit, journal }) {
  const [wire, submitted] = signedRequest(payload, reviewKey);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let receipt;
    try { receipt = await submit(wire); }
    catch (error) { if (!recoverable(error)) throw error; }
    const readback = journal.read(context);
    const confirmed = payload.action === 'claim' ? readback?.claim?.receipt_sha256 === submitted
      : readback?.decision?.receipt_sha256 === submitted;
    if (payload.action === 'complete' && confirmed) return readback;
    if (payload.action === 'claim' && readback?.state === 'in_progress'
      && (!confirmed || receipt?.receipt_sha256 === submitted)) return readback;
    if (payload.action === 'claim' && readback?.state === 'decided'
      && isDeepStrictEqual(readback.decision.materials, payload.materials)) return readback;
  }
  throw Error('qa_stage_submit_registration_unconfirmed');
}

async function readPublishedStage(context, decision, options) {
  if (!decision?.pending_criteria.length) return null;
  const { registerStage, readStageApproval } = options;
  let wanted;
  try {
    await publishQaStage(context, decision, { ...options, registerStage: envelope => {
      wanted = digest(Buffer.from(envelope.body, 'base64url'));
      return registerStage(envelope);
    } });
  } catch (error) { if (!wanted || !recoverable(error)) throw error; }
  const stored = readStageApproval(context);
  if (stored?.receipt_sha256 !== wanted) throw Error('qa_stage_submit_registration_unconfirmed');
  return stored;
}

export async function sampleProtectedStage(context, options) {
  const { reviewer, reviewKey, intent, runJudge, readCase, journal, readStageApproval,
    allowInitialEmpty = false, now = Date.now } = options;
  const { identity, developmentActor, developmentRunId } = context;
  if (reviewer === developmentActor || reviewKey?.asymmetricKeyType !== 'ed25519') {
    throw Error('poteto_qa_stage_reviewer_invalid');
  }
  const stored = readStageApproval(context);
  if (stored) return stored;
  if (!Number.isFinite(Date.parse(context.candidateRecordedAt))) return null;
  const previous = journal.read(context);
  if (previous?.state === 'in_progress') return null;
  const materials = collectStageMaterials(context, readCase);
  const previousPending = previous?.decision?.pending_criteria ?? [];
  if (previousPending.length && !materials.some(({ criterion }) => previousPending.includes(criterion))) {
    return readPublishedStage(context, previous.decision, options);
  }
  if ((!materials.length && !allowInitialEmpty) || !eligibleQaStageCriteria(context, readCase).length) return null;
  if (previous && isDeepStrictEqual(previous.decision.materials, materials)) return null;

  const common = { schema_version: stageDecisionJournalSchema, ...identity,
    development_actor: developmentActor, development_run_id: developmentRunId,
    reviewer, claim_id: randomUUID(), materials, previous_receipt_sha256: previous?.decision?.receipt_sha256 ?? null };
  const claim = { ...common, action: 'claim', issued_at: new Date(now()).toISOString() };
  const reserved = await submitDecision(claim, context, options);
  if (reserved?.state === 'decided') return readPublishedStage(context, reserved.decision, options);
  if (reserved?.claim?.claim_id !== common.claim_id) return null;
  const prior = previous ? { receipt_sha256: previous.decision.receipt_sha256,
    pending_criteria: previous.decision.pending_criteria, materials: previous.decision.materials } : null;
  const decision = await judgeQaStage(context, { intent, runJudge, readCase, materials, previous: prior });
  if (!decision) return null;
  const completed = { ...common, ...decision, action: 'complete', issued_at: new Date(now()).toISOString() };
  const confirmed = await submitDecision(completed, context, options);
  if (confirmed?.state !== 'decided' || confirmed.decision.claim_id !== common.claim_id) {
    throw Error('qa_stage_submit_registration_unconfirmed');
  }
  return readPublishedStage(context, confirmed.decision, options);
}
