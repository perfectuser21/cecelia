import { expect, it, vi } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import { liveQaStageContext } from './poteto-qa-issuer.mjs';
import { judgeQaStage, reviewQaStage } from './poteto-qa-stage-review.mjs';
import { createRegistrationReplay, createStageRegistration } from './poteto-qa-registrar-service.mjs';
import { registerReviewedCases } from './poteto-qa-registrar.mjs';
import { authorMissingCases } from './poteto-qa-author.mjs';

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
    expect(JSON.parse(body).pending_criteria).toEqual([criterion]);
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

it('混合项获批后仍以原文为键生成并复核合前业务用例', async () => {
  const { pin, options, reviewKeys, execute } = setup();
  const runJudge = vi.fn(async (prompt, instructions, role) => {
    const input = JSON.parse(prompt);
    expect(input).toMatchObject({ missing: [criterion], mixed_plan: plan });
    expect(instructions).toContain('before');
    return { stdin_sha256: hash(prompt), stdout: native(role === 'case-review'
      ? { approved: true, proposals_sha256: input.proposals_sha256 }
      : { proposals: [{ criterion, assertion: { kind: 'json_scalar', path: 'config.json', pointer: ['enabled'], equals: true } }] }) };
  });
  const readStageApproval = () => ({ pending_criteria: [criterion] });
  let saved;
  const register = envelope => registerReviewedCases({ envelope, key: reviewKeys.publicKey, ledger: options.ledger,
    replay: (request, entries) => createRegistrationReplay({ cfg: { after_merge: [] }, ledger: options.ledger,
      stageStore: { read: readStageApproval }, runAsQa: () => entries.map(({ case: item }) => ({
        criterion, fixture_sha256: item.fixture_sha256, base_revision: pin.base, head_revision: pin.head,
        base_exit: execute(item.fixtureBytes, pin.base), head_exit: execute(item.fixtureBytes, pin.head),
      })) })(request),
    save: entry => { saved = entry.registration; return entry; },
  });
  const result = await authorMissingCases(pin, { ...options, runJudge, register, readStageApproval,
    readCase: key => key.criterion !== criterion || saved });
  expect(runJudge).toHaveBeenCalledTimes(2);
  expect(result.registrations).toMatchObject([{ criterion }]);
});

it('未经独立批准不得重放混合项', async () => {
  const { pin, options } = setup();
  const runAsQa = vi.fn();
  const replay = createRegistrationReplay({ cfg: { after_merge: [] }, ledger: options.ledger, runAsQa });
  await expect(replay({ ...pin, proposals: [{ criterion }] })).rejects.toThrow('qa_registrar_stage_delivery_unsupported');
  expect(runAsQa).not.toHaveBeenCalled();
});
