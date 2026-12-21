import { it, expect, vi } from 'vitest';
import { fixture, hash, native } from './qa-authored-delivery-fixture.js';
import author from './qa-author-contract.cjs';
import { issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { readIndependentE2E, verifyIndependentE2EClaims } from '../../src/lib/poteto-independent-e2e.js';

const criterion = '业务回归与独立验证、主线读回。不改客户数据，不外发。';
const plan = { criterion, before: criterion.replace('主线读回', ''), after: '主线读回' };
const receipt = hash('阶段批准');

async function sample(drift = false) {
  const { task, pin, options, keys } = fixture({ headed: true, workspace: true });
  const { acceptance, intent } = task.result.coding_pathway_selection;
  acceptance.splice(1, Infinity, criterion);
  task.result.coding_pathway_stage_verification.pending_criteria = [criterion];
  pin.criteria_sha256 = author.criteriaDigest(acceptance);
  const runRevision = vi.fn(async req => {
    const passed = req.revision === pin.head;
    const result = { actor: req.qa_actor, repo: req.repo, revision: req.revision, qa_run_id: req.qa_run_id,
      stdin_sha256: hash(req.stdin), code: 0, provider: 'codex',
      observations: req.criteria.map(({ criterion: name }) => ({ criterion: name, case_id: 'runtime-tested',
        case_pin: { kind: 'sha256', value: hash(drift && passed && name === criterion ? '另一用例' : name) },
        observation: passed ? '通过' : '待修复', bytes: Buffer.from(req.revision + name), passed })) };
    return { ...result, stdout: native({ verdict: passed ? 'PASS' : 'FAIL',
      evidence_sha256: potetoQaObservationDigest(result) }) };
  });
  const formatStageInput = pending => JSON.stringify({ intent, acceptance, after_merge: pending });
  task.result.independent_e2e = await issuePotetoQa({ pin, qaActor: '独立验收', stdin: formatStageInput([]), formatStageInput },
    { ...options.ledger, signingKey: keys.privateKey, runRevision, writeProof: async () => true,
      readStageApproval: async () => ({ pending_criteria: [criterion], receipt_sha256: receipt }) });
  const claims = JSON.parse(Buffer.from(task.result.independent_e2e.body, 'base64url'));
  return { task, pin, keys, acceptance, runRevision, claims };
}

it('双版本执行原文用例，只有主线读回后移，保留阶段批准和真实业务结果', async () => {
  const { task, pin, keys, acceptance, runRevision, claims } = await sample();
  expect(runRevision.mock.calls.map(([req]) => req.revision)).toEqual([pin.base, pin.head]);
  for (const [req] of runRevision.mock.calls) {
    expect(req.criteria.map(item => item.criterion)).toEqual(acceptance);
    expect(JSON.parse(req.stdin)).toMatchObject({ acceptance, after_merge: [plan.after], mixed_plan: plan });
    expect(claims.evidence[1]).toMatchObject({ criterion, pending: 'after_merge', mixed_plan: plan,
      input_sha256: hash(req.stdin), stage_approval_sha256: receipt,
      base: { sha256: hash(pin.base + criterion) }, head: { sha256: hash(pin.head + criterion) } });
  }
  expect(readIndependentE2E(task, pin, keys.publicKey, [criterion]))
    .toMatchObject({ mixed_plan: plan, pending_criteria: [criterion], stage_approval_sha256: receipt });
});

it('拒绝在两次执行间替换混合用例', async () => {
  await expect(sample(true)).rejects.toThrow('mixed_case');
});

it('拒绝旧整项后移、删改合前证据及普通路径混入拆分计划', async () => {
  const { task, pin, claims } = await sample();
  for (const mutate of [
    item => { delete item.mixed_plan; delete item.input_sha256; delete item.base; delete item.head; },
    item => { item.mixed_plan.before = '缩减要求'; },
    item => { delete item.stage_approval_sha256; },
    item => { delete item.head; },
    item => { item.input_sha256 = hash('不同输入'); },
    item => { delete item.base.case_pin; delete item.head.case_pin; delete item.base.case_id; delete item.head.case_id; },
    item => { item.head.case_pin.value = hash('不同用例'); },
    (_, ordinary) => { ordinary.mixed_plan = plan; },
  ]) {
    const proof = structuredClone(claims);
    mutate(proof.evidence[1], proof.evidence[0]);
    expect(verifyIndependentE2EClaims(task, pin, proof, [criterion])).toBeNull();
  }
});
