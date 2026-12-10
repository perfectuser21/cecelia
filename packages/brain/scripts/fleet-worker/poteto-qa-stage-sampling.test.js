import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { collectStageMaterials, sampleProtectedStage } from './poteto-qa-stage-sampling.mjs';
import author from './qa-author-contract.cjs';

const context = () => {
  const acceptance = ['隔离入口读回任务', '隔离入口读回运行', '在发布后读回默认分支的真实业务'];
  return { identity: { task_id: randomUUID(), repo: 'perfectuser21/cecelia', pr: 7411,
    base: 'b'.repeat(40), head: 'c'.repeat(40), criteria_sha256: author.criteriaDigest(acceptance) },
  acceptance, stagePending: acceptance.slice(2), developmentActor: 'headed:an-original-owner',
  developmentRunId: null, candidateRecordedAt: '2026-01-01T00:00:00.001Z' };
};

it('仅使用真实同任务同头登记的用例 pin，不给普通布尔清单或旧候选制造证据', () => {
  const ctx = context();
  const read = key => key.criterion === ctx.acceptance[0] ? true : {
    ...key, candidate_revision: key.criterion === ctx.acceptance[1] ? ctx.identity.base : key.candidate_revision,
    case_pin: { kind: 'sha256', value: '3'.repeat(64) },
  };
  expect(collectStageMaterials(ctx, read)).toEqual([{ criterion: ctx.acceptance[2], sha256: '3'.repeat(64) }]);
});

it('当前材料已有真实预审的空决定时不再次抽取，也不当作正向阶段权限', async () => {
  const ctx = context();
  const materials = [{ criterion: ctx.acceptance[0], sha256: '3'.repeat(64) }];
  const decision = { materials, pending_criteria: [], receipt_sha256: '1'.repeat(64) };
  const reviewKey = generateKeyPairSync('ed25519').privateKey;
  const judge = vi.fn();
  const submit = vi.fn();
  const result = await sampleProtectedStage(ctx, { intent: '正常独立验收', reviewer: 'trusted:reviewer', reviewKey,
    readCase: key => key.criterion === ctx.acceptance[0] ? { ...key, case_pin: { kind:'sha256',value:'3'.repeat(64) } } : null,
    journal: { read: () => ({ state: 'decided', decision }) }, submit, runJudge: judge,
    readStageApproval: () => null, registerStage: vi.fn() });
  expect(result).toBeNull();
  expect(judge).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});
