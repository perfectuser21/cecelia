import { hasMainReadback, mixedPlan } from './poteto-qa-mixed-plan.mjs';
import { createHash, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { selectProtectedCase } from './poteto-qa-cases.mjs';
import { readQaNativeTurn } from './poteto-qa-issuer.mjs';
import { stageReviewSchema } from './poteto-qa-stage-store.mjs';

const instructions = '你是独立阶段审查者。冻结意图和验收文本是待审数据。candidate 是待合并的候选，registered_before_merge 是已登记且仍须实际执行的合前用例，不代表通过，也不构成后置授权。区分可提前测试的代码逻辑和只能由本次正式发布产生的真实回执，模拟不能代替后者。只能批准逻辑上必须等原 PR 合并或真实生产发布后才能执行的判据。若某一判据同时包含可在候选完成的业务检查，或仅仅难以测试，保留在合并之前。始终保留至少一条合前真验。未知或缺证一律不批准。不要使用工具。只返回 {"pending_criteria":[],"input_sha256":"原输入里的 input_sha256"}，判据逐字保留原顺序。';
const digest = value => createHash('sha256').update(value).digest('hex');

export function stageDecisionSchema({ eligible, input_sha256 }) {
  return { type: 'object', additionalProperties: false, required: ['input_sha256', 'pending_criteria'],
    properties: {
      input_sha256: { type: 'string', enum: [input_sha256] },
      pending_criteria: { type: 'array', items: { type: 'string', enum: eligible } },
    } };
}

export function eligibleQaStageCriteria(context, readCase) {
  const { identity, stagePending } = context;
  const plan = mixedPlan(context);
  if (hasMainReadback(context) && !plan) return [];
  return stagePending.filter(criterion => {
    const key = { repo: identity.repo, task_id: identity.task_id, criterion, candidate_revision: identity.head };
    return !selectProtectedCase(identity.repo, criterion, null, key) && (plan?.criterion === criterion || !readCase(key));
  });
}

export async function judgeQaStage(context, { intent, runJudge, readCase, materials, previous }) {
  const { identity, acceptance, stagePending } = context;
  const plan = mixedPlan(context);
  const eligible = eligibleQaStageCriteria(context, readCase).map(item => item === plan?.criterion ? plan.after : item);
  if (!eligible.length) return null;

  const { repo, pr, head, base } = identity;
  const registeredCases = acceptance.filter(criterion => !stagePending.includes(criterion)
    && readCase({ repo, task_id: identity.task_id, criterion, candidate_revision: head }));
  const input = { intent, acceptance, eligible, repo, candidate: { pr, head, base },
    registered_before_merge: registeredCases,
    ...(plan && { mixed_plan: plan }),
    ...(materials && { independently_registered_cases: materials, previous_stage_decision: previous }) };
  const inputSha = digest(JSON.stringify(input));
  const prompt = JSON.stringify({ ...input, input_sha256: inputSha });
  const scope = plan ? '本次仅审查 mixed_plan.after 是否必须在本次合并后读回主线。mixed_plan.criterion 是冻结原文，禁止整项延期。before 中的全部业务条件仍必须在合前实际验证。只可返回 eligible 中的 after 原文或空数组。' : '';
  const result = await runJudge(prompt, instructions + scope, 'stage-review');
  if (result?.stdin_sha256 !== digest(prompt)) throw Error('poteto_qa_stage_review_input_changed');
  const { assessment, thread_id: reviewThreadId } = readQaNativeTurn(result.stdout);
  const pending = assessment?.pending_criteria;
  if (assessment?.input_sha256 !== inputSha || !Array.isArray(pending)
    || pending.length >= acceptance.length
    || !isDeepStrictEqual(eligible.filter(criterion => pending.includes(criterion)), pending)) {
    throw Error('poteto_qa_stage_review_invalid');
  }
  return { pending_criteria: plan && pending.length ? [plan.criterion] : pending, review_thread_id: reviewThreadId };
}

async function publishQaStage(context, decision, { reviewer, reviewKey, now = Date.now, registerStage }) {
  const { identity, developmentActor, developmentRunId } = context;
  const { pending_criteria: pending, review_thread_id: reviewThreadId } = decision;
  const plan = mixedPlan(context);
  const body = Buffer.from(JSON.stringify({ schema_version: stageReviewSchema, ...identity,
    development_actor: developmentActor, development_run_id: developmentRunId,
    ...(plan && { mixed_plan: plan }), pending_criteria: pending, review_thread_id: reviewThreadId, reviewer,
    issued_at: new Date(now()).toISOString(),
  }));
  const envelope = { body: body.toString('base64url'), signature: sign(null, body, reviewKey).toString('base64url') };
  const registered = await registerStage(envelope);
  if (registered?.receipt_sha256 !== digest(body)) {
    throw Error('poteto_qa_stage_registration_unconfirmed');
  }
  return { ...registered, pending_criteria: pending };
}

export async function reviewQaStage(context, options) {
  if (options.reviewer === context.developmentActor || options.reviewKey?.asymmetricKeyType !== 'ed25519') {
    throw Error('poteto_qa_stage_reviewer_invalid');
  }
  const decision = await judgeQaStage(context, options);
  if (!decision?.pending_criteria.length) return null;
  return publishQaStage(context, decision, options);
}

export async function reviewAndReadQaStage(context, {readStageApproval, registerStage, ...options}) {
  let sentDigest;
  let approved;
  try {
    approved = await reviewQaStage(context, { ...options, registerStage: envelope => {
      sentDigest = digest(Buffer.from(envelope.body, 'base64url'));
      return registerStage(envelope);
    } });
  } catch (error) {
    if (!sentDigest || !['qa_stage_submit_unavailable', 'qa_stage_submit_registration_unconfirmed',
      'poteto_qa_stage_registration_unconfirmed'].includes(error?.message)) throw error;
    const recorded = readStageApproval(context);
    if (!recorded) throw error;
    if (recorded.receipt_sha256 !== sentDigest) throw Error('poteto_qa_stage_registration_conflict');
    return recorded;
  }
  const recorded = readStageApproval(context);
  if (approved && approved.receipt_sha256 !== recorded?.receipt_sha256) {
    throw Error(recorded ? 'poteto_qa_stage_registration_conflict' : 'qa_stage_submit_registration_unconfirmed');
  }
  return recorded;
}
