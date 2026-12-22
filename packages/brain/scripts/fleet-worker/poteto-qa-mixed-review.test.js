import { expect, it } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { judgeQaStage, reviewQaStage } from './poteto-qa-stage-review.mjs';
import { createStageRegistration } from './poteto-qa-registrar-service.mjs';

const criterion = '配置文件 config.json 的 enabled 为 true，主线读回';
const plan = { criterion, before: '配置文件 config.json 的 enabled 为 true，', after: '主线读回' };

function setup() {
  const data = fixture({ headed: true, workspace: true, noPending: true, firstCriterion: criterion });
  const { task, pin, pull } = data;
  const stage = task.result.coding_pathway_stage_verification;
  stage.evidence.shift();
  stage.pending_criteria = [criterion];
  return { ...data, context: liveQaStageContext(task, pin, pull) };
}

it('仅审查主线读回，拒绝整项批准，按原文登记独立审查结果', async () => {
  const { context, options, reviewKeys } = setup();
  const reviewer = 'independent:stage';
  const judge = pending_criteria => async prompt => ({
    stdin_sha256: hash(prompt), stdout: native({ pending_criteria, input_sha256: JSON.parse(prompt).input_sha256 }),
  });
  await expect(judgeQaStage(context, { ...options, runJudge: judge([criterion]) }))
    .rejects.toThrow('poteto_qa_stage_review_invalid');
  const store = { register(envelope) {
    const body = Buffer.from(envelope.body, 'base64url');
    expect(JSON.parse(body)).toMatchObject({pending_criteria:[criterion], mixed_plan:plan});
    return { receipt_sha256: hash(body) };
  } };
  const readCase = () => true;
  const registerStage = createStageRegistration({ ledger: options.ledger, publicKey: reviewKeys.publicKey,
    store, reviewer, readCase, ensureActive() {} });
  const result = await reviewQaStage(context, { ...options, registerStage, reviewer, readCase,
    runJudge: async prompt => {
      expect(JSON.parse(prompt)).toMatchObject({ eligible: [plan.after], mixed_plan: plan });
      return judge([plan.after])(prompt);
    } });
  expect(result.pending_criteria).toEqual([criterion]);
});

it.each(['候选实跑，主线读回数据', '候选实跑，主线读回、主线读回', '候选实跑并主线读回'])(
  '含糊的主线读回不得回落到整项延期 %s', async text => {
    const { context, options } = setup();
    context.acceptance[0] = text;
    context.stagePending = [text];
    const runJudge = async prompt => ({ stdin_sha256: hash(prompt),
      stdout: native({ pending_criteria: [text], input_sha256: JSON.parse(prompt).input_sha256 }) });
    await expect(judgeQaStage(context, { ...options, runJudge })).resolves.toBeNull();
  });
