import { expect, it, vi } from 'vitest';
import { verifyTaskCompletionPr } from '../task-completion-pr.js';
import { managedCiRecoveryMutationError } from '../coding-pathway-completion.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

const id = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const repo = 'perfectuser21/cecelia';
const url = 'https://github.com/perfectuser21/cecelia/pull/7424';
const head = '59444f51' + 'a'.repeat(32);
const merge = '6f17e6c88620275937010d6e3776de0cfdf0eed1';
const pr = { url, state: 'MERGED', mergedAt: '2026-12-24T08:13:00Z', headRefOid: head, mergeCommit: { oid: merge } };
const { coding_pathway_selection: selection } = codingReceipt(id);
const digest = 'd'.repeat(64);
const identity = { schema_version: 1, task_id: id, actor: selection.actor, repo, pr_number: 7424, pr_url: url, head_sha: head };
const task = {
  id, project_id: 'cccccccc-cccc-4ccc-bccc-cccccccccccc', task_type: 'dev', status: 'in_progress', claimed_by: selection.actor,
  payload: { repo: 'cecelia', branch: 'cp-director', work_kind: 'coding_mutation', base_sha: 'b'.repeat(40) },
  result: {
    coding_pathway_selection: selection,
    ship_candidate: {
      ...identity, stage: 'candidate', pr_state: 'OPEN', merged: false, dod_evidence: { [selection.acceptance[0]]: digest },
      evidence: [{ verifier: 'independent', head_sha: head, path: '/fixture/report', result: 'PASS', command: 'node --test', sha256: digest }],
    },
  },
};
const terminal = { ...identity, pr_state: 'MERGED', merge_sha: merge, pending_criteria: [] };
const handoff = { schema_version: 1, task_id: id, verdict: 'PASS', artifacts: { pr_urls: [url] } };
const request = { result: { ship_terminal: terminal, handoff } };
const deps = { readPr: async () => pr, verifyDelivery: async () => true };

it.each(['dev', 'codex_dev'])('#7424 %s 的合并与独立验收不足以证明线上交付', async task_type => {
  const verifyDirector = vi.fn().mockRejectedValue(Object.assign(Error('未能读回版本'), { code: 'DIRECTOR_VERSION_MISSING' }));
  await expect(verifyTaskCompletionPr({ ...task, task_type }, request, { ...deps, verifyDirector }))
    .rejects.toMatchObject({ code: 'DIRECTOR_VERSION_MISSING' });
});

it('交付、终态和交接凭据必须返回给同一个原子更新', async () => {
  const director_delivery = { task_id: id, merge_sha: merge };
  const verifyDirector = vi.fn().mockResolvedValue({ director_delivery });
  const outcome = await verifyTaskCompletionPr(task, request, { ...deps, verifyDirector });
  expect(outcome.stageResult).toEqual({ director_delivery, ship_terminal: terminal, handoff });
  expect(verifyDirector).toHaveBeenCalledWith(task, pr);
});

it('不允许自填或清空受保护的交付回执', () => {
  for (const director_delivery of [{ task_id: id, merge_sha: merge }, null]) {
    expect(managedCiRecoveryMutationError({ director_delivery })).toMatchObject({ code: 'DIRECTOR_DELIVERY_RESERVED' });
  }
});
