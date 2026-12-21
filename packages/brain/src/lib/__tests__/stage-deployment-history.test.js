import { expect, it, vi } from 'vitest';
import { loadDeploymentRetentionRuntime } from '../deploy-retention-runtime.js';
import { hasSuccessfulRelease } from '../stage-deployment-history.js';

vi.mock('../deploy-retention-runtime.js', () => ({ loadDeploymentRetentionRuntime: vi.fn() }));

function fixture() {
  const original = {
    deployment_id: '12345678-0000-4000-8000-000000000001', git_sha: 'a'.repeat(40),
    version: '1.445.587', image_id: 'sha256:' + '3'.repeat(64), outcome: 'success',
    confirmed_at: '2026-12-21T06:49:36Z', business_readback: { status: 'passed' },
  };
  const latest = { ...original, deployment_id: '12345678-0000-4000-8000-000000000002',
    git_sha: 'b'.repeat(40), image_id: 'sha256:' + '4'.repeat(64), confirmed_at: '2026-12-21T07:25:00Z' };
  const state = { schema_version: 1, generation: 3, pending: null, successes: [latest, original] };
  const row = { request: { ...original }, receipt: structuredClone(original) };
  const options = { mergedAt: '2026-12-21T05:58:22Z', receipt: { ...latest, container_id: 'live' } };
  const read = vi.fn(async key => {
    if (key === 'ledger.json') return structuredClone(state);
    if (key === 'deployment-' + original.deployment_id + '.json') return row;
    throw Error('unexpected read');
  });
  loadDeploymentRetentionRuntime.mockResolvedValue({ createRuntime: async () => ({ store: { read } }) });
  return { state, original, row, options, read, check: () => hasSuccessfulRelease(original.git_sha, latest.git_sha, options) };
}

it('checks both the successful prior deployment and the current settlement', async () => {
  await expect(fixture().check()).resolves.toBe(true);
});

it.each([
  f => f.state.successes.pop(),
  f => { f.state.pending = {}; },
  f => { f.row.request.git_sha = 'c'.repeat(40); },
  f => { f.row.target_image_id = 'sha256:' + '5'.repeat(64); },
  f => { f.row.receipt.version = '1.445.500'; },
  f => { f.options.receipt.image_id = f.original.image_id; },
  f => { f.options.mergedAt = '2026-12-21T07:00:00Z'; },
  f => { f.original.business_readback.status = f.row.receipt.business_readback.status = 'failed'; },
  f => { f.read.mockResolvedValueOnce({ ...structuredClone(f.state), generation: 2 }); },
])('rejects missing, inconsistent or changing release evidence %s', async change => {
  const f = fixture();
  change(f);
  await expect(f.check()).resolves.toBe(false);
});
