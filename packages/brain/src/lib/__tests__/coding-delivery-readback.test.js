import { expect, it } from 'vitest';
import { checkCodingDelivery } from '../coding-delivery-readback.js';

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
  ['未合并', { state: 'OPEN' }, 'pr_identity_mismatch'],
  ['当前主线缺少该提交', { status: 'diverged' }, 'pr_identity_mismatch'],
  ['不同祖先', { ancestor: head }, 'pr_identity_mismatch'],
  ['合并基线漂移', { parent: task.payload.base_sha }, 'pr_identity_mismatch'],
  ['必需检查缺失', { checks: [] }, 'pr_evidence_pending'],
  ['必需检查未执行', { checks: ['skipping'] }, 'pr_evidence_pending'],
  ['必需检查失败', { checks: ['pass', 'fail'] }, 'pr_evidence_pending'],
  ['必需检查运行中', { checks: ['pass', 'pending'] }, 'pr_evidence_pending'],
])('%s', async (_, patch, expected) => {
  const read = async ([command, path]) => {
    if (command === 'pr') return (patch.checks ?? ['pass']).map(bucket => ({bucket}));
    if (path === `repos/${repo}/commits/${merge}`) return {base:patch.parent ?? base};
    if (path === `repos/${repo}/compare/${merge}...main`) return {ancestor:patch.ancestor ?? merge, status:patch.status ?? 'ahead'};
    throw Error(path);
  };
  await expect(checkCodingDelivery(task, {...pr, state:patch.state ?? pr.state}, read)).resolves.toBe(expected);
});
