import { expect, it } from 'vitest';
import { createCentralToonflowDeliveryJob } from '../central-toonflow-qa.js';
import { codingPathwayCompletionError } from '../coding-pathway-completion.js';
import { head, mergeSha, pr, repo, runId, shipping, taskId, url } from './toonflow-delivery-fixture.js';

function authorized() {
  const f = shipping();
  f.task.description = '合并后登记下一棒核对改动。';
  f.task.result.toonflow_follow_up = { schema_version: 1, actor: f.task.claimed_by, task_id: taskId, run_id: runId,
    next_steps: [{ kind: 'dispatch_headless', title: '核对改动', detail: '读回合并提交' }] };
  return f;
}

it('通用完成请求不能抢先结单丢失下一棒', () => {
  const { task } = authorized();
  const terminal = { schema_version: 1, task_id: taskId, repo, actor: task.claimed_by,
    pr_number: pr, pr_url: url, head_sha: head, merge_sha: mergeSha, pr_state: 'MERGED', pending_criteria: [] };
  expect(codingPathwayCompletionError(task, 'completed', { terminal }))
    .toMatchObject({ code: 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED' });
});

it.each([
  ['无原需求授权', task => { task.description = '核对改动'; }],
  ['授权下一棒缺失', task => { delete task.result.toonflow_follow_up; }],
])('%s 时不合并不交接', async (_, mutate) => {
  const f = authorized();
  mutate(f.task);
  await f.run(f.pool);
  expect(f.pull.merged).toBe(false);
  expect(f.task.status).toBe('in_progress');
});

it('无宿主许可不发起合并，交付核验失败不生成交接', async () => {
  const f = authorized();
  const held = createCentralToonflowDeliveryJob({ ...f.options, verifyShipping: async () => ({ mode: 'held' }) });
  await held(f.pool);
  expect(f.pull.merged).toBe(false);
  f.readDelivery.mockRejectedValueOnce(Error('无法确认基线'));
  await f.run(f.pool);
  expect(f.pull.merged).toBe(true);
  expect(f.task.status).toBe('in_progress');
  expect(f.task.result.handoff).toBeUndefined();
  await f.run(f.pool);
  expect(f.task.status).toBe('completed');
  f.task.result.ship_candidate.evidence[0].result = 'FAIL';
  await f.run(f.pool);
  expect(f.afterCompletion).not.toHaveBeenCalled();
});
