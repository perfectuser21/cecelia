import { describe, expect, it, vi } from 'vitest';
import { reconcileVerifiedMerge } from '../verified-merge-reconciliation.js';

const TASK_ID = '3009e535-bedc-4c50-b3a6-f58ea6a7dbae';
const HEAD = 'adf3a085d949ef50b4802aaefec3355bda7bcc28';
const MERGE = 'a6cf608d4af99354004835acb27c569c2cff8c15';

describe('verified merge reconciliation', () => {
  it('completes an orphan-failed task from signed evidence and exact GitHub merge facts', async () => {
    const task = {
      id: TASK_ID,
      status: 'failed',
      payload: {
        base_repo: 'perfectuser21/cecelia',
        base_sha: 'c5a5beb0de228f8bb7cc37c836acd7300a066a02',
        error_details: { type: 'orphan_detected', reason: 'process_disappeared' },
      },
      result: {
        coding_pathway_selection: { acceptance: ['frozen criterion'] },
        coding_pathway_verification: {
          pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106',
          head_sha: HEAD,
        },
        independent_e2e: { body: 'signed-body', signature: 'signed-value' },
      },
    };
    const pool = {
      query: vi.fn().mockResolvedValueOnce({ rows: [structuredClone(task)] }),
      connect: vi.fn(),
    };
    const readIndependent = vi.fn(() => ({
      task_id: TASK_ID,
      repo: 'perfectuser21/cecelia',
      pr: 7106,
      head: HEAD,
      verdict: 'PASS',
    }));
    const readPr = vi.fn(async () => ({
      url: 'https://github.com/perfectuser21/cecelia/pull/7106',
      state: 'MERGED',
      headRefOid: HEAD,
      mergedAt: '2026-12-01T10:40:49Z',
      mergeCommit: { oid: MERGE },
    }));

    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, readIndependent, readPr }))
      .resolves.toMatchObject({ status: 'completed', merge_sha: MERGE, replay: false });
  });
});
