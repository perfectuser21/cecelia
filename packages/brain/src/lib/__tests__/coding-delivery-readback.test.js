import { expect, it } from 'vitest';
import { verifyCodingDelivery } from '../coding-delivery-readback.js';
import { managedCiRecoveryMutationError } from '../coding-pathway-completion.js';

const repo = 'perfectuser21/cecelia', base = 'b'.repeat(40), head = 'a'.repeat(40), merge = 'c'.repeat(40);
const task = {
  task_type: 'dev', payload: { branch: 'cp-test', base_sha: 'f'.repeat(40) },
  result: {
    independent_e2e: { repo, comparisons: [{base: {revision:base}}] },
    ship_candidate: {repo}, coding_pathway_verification: {head_sha:head},
  },
};
const pr = { url: `https://github.com/${repo}/pull/1`, state: 'MERGED', baseRefName: 'main', headRefName: 'cp-test',
  headRefOid: head, isCrossRepository: false, mergeCommit: {oid: merge} };

it.each([
  ['当前主线包含合并提交，父提交为刷新后的实测基线', {}, true],
  ['未合并', { state: 'OPEN' }, false],
  ['当前主线缺少该提交', { status: 'diverged' }, false],
  ['不同祖先', { ancestor: head }, false],
  ['合并基线漂移', { parent: task.payload.base_sha }, false],
  ['必需检查缺失', { checks: [] }, false],
  ['必需检查未执行', { checks: ['skipping'] }, false],
  ['必需检查失败', { checks: ['pass', 'fail'] }, false],
  ['必需检查运行中', { checks: ['pass', 'pending'] }, false],
])('%s', async (_, patch, expected) => {
  const read = async ([command, path]) => {
    if (command === 'pr') return (patch.checks ?? ['pass']).map(bucket => ({bucket}));
    if (path === `repos/${repo}/commits/${merge}`) return {base:patch.parent ?? base};
    if (path === `repos/${repo}/compare/${merge}...main`) return {ancestor:patch.ancestor ?? merge, status:patch.status ?? 'ahead'};
    throw Error(path);
  };
  await expect(verifyCodingDelivery(task, {...pr, state:patch.state ?? pr.state}, read)).resolves.toBe(expected);
});

it('普通写入口拒绝自填独立回执和擦除历史记录', () => {
  for (const independent_e2e of [{verdict:'PASS'}, null]) {
    expect(managedCiRecoveryMutationError({independent_e2e})).toMatchObject({code:'CODING_INDEPENDENT_EVIDENCE_RESERVED'});
  }
});
