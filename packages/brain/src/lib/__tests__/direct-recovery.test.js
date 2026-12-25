import { expect, it } from 'vitest';
import { prepareBlockedMerge, verifyBlockedReplay } from '../blocked-merge-evidence.js';
import { managedCiRecoveryMutationError, readShippingEvidence } from '../coding-pathway-completion.js';
import { directFixture } from './direct-proof-fixture.js';

it('按冻结授权复核过期原单，保留历史并单独关联发布证据', () => {
  const { task, grant, history } = directFixture();
  expect(readShippingEvidence(task)).toBeNull();
  const proposed = prepareBlockedMerge(task, grant, history);
  expect(proposed.result.ship_terminal.pending_criteria).toEqual([]);
  expect(task.result.ship_terminal.pending_criteria).toEqual(['生产发布与实测']);
  expect(proposed.result.ship_candidate.evidence).toHaveLength(2);
  expect(proposed.result.director_delivery).toBeUndefined();
  const result = { ...proposed.result, verified_merge_reconciliation: { previous_terminal: task.result.ship_terminal } };
  verifyBlockedReplay({ ...task, result }, grant, history);
  result.ship_candidate.evidence[1].sha256 = 'a'.repeat(64);
  expect(() => verifyBlockedReplay({ ...task, result }, grant, history)).toThrow();
});

it('不接受自报复核回执', () => {
  expect(managedCiRecoveryMutationError({ verified_merge_reconciliation: {} })).toBeTruthy();
});
