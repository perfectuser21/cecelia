// 用部署前后都存在的阶段审查入口回放。只替换模型的回话，不登记用例或签发凭证。
import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { judgeQaStage } from './poteto-qa-stage-review.mjs';

it('同一任务只允许审查读回子句，登记键及合前约束不随模型回复变化', async () => {
  const identity = { repo: 'perfectuser21/zenithjoy-workspace', task_id: randomUUID(),
    pr: 47, base: '1'.repeat(40), head: '2'.repeat(40) };
  const criterion = '先做脱敏回归、主线读回。禁止外发。';
  const acceptance = ['核对输入', criterion];
  const context = { identity, acceptance, stagePending: [criterion], developmentRunId: null };
  const original = structuredClone(context);
  async function run(pending) {
    let seen;
    const result = await judgeQaStage(context, {
      intent: '仅离线验证', readCase: () => null, runJudge: async prompt => {
        seen = JSON.parse(prompt);
        const answer = { input_sha256: seen.input_sha256, pending_criteria: pending(seen.eligible) };
        const stdout = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
          { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
          { type: 'turn.completed' }].map(row => JSON.stringify(row)).join('\n');
        return { stdout, stdin_sha256: createHash('sha256').update(prompt).digest('hex') };
      },
    });
    return { result, seen };
  }
  const { result, seen } = await run(eligible => eligible.filter(item => item === '主线读回'));
  expect(seen.eligible).toEqual(['主线读回']);
  expect(seen.candidate).toEqual({ pr: identity.pr, head: identity.head, base: identity.base });
  expect(seen.mixed_plan).toEqual({ criterion, before: '先做脱敏回归、。禁止外发。', after: '主线读回' });
  expect(result.pending_criteria).toEqual([criterion]);
  await expect(run(() => [criterion])).rejects.toThrow('poteto_qa_stage_review_invalid');
  expect((await run(() => [])).result.pending_criteria).toEqual([]);
  expect(context).toEqual(original);
});
