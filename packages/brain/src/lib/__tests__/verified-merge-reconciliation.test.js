import { describe, expect, it, vi } from 'vitest';
import { reconcileVerifiedMerge } from '../verified-merge-reconciliation.js';

const TASK_ID = '3009e535-bedc-4c50-b3a6-f58ea6a7dbae';
const HEAD = 'adf3a085d949ef50b4802aaefec3355bda7bcc28';
const MERGE = 'a6cf608d4af99354004835acb27c569c2cff8c15';

describe('verified merge reconciliation', () => {
  it('completes an orphan-failed task from independent evidence and exact GitHub merge facts', async () => {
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
      },
    };
    const client = {
      query: vi.fn(async (sql) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [], rowCount: 0 };
        if (sql.startsWith('UPDATE tasks')) return { rows: [{ status: 'completed' }], rowCount: 1 };
        if (sql.startsWith('INSERT INTO task_events')) return { rows: [], rowCount: 1 };
        throw new Error(`unexpected SQL: ${sql}`);
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn().mockResolvedValueOnce({ rows: [structuredClone(task)] }),
      connect: vi.fn(async () => client),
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

    await expect(reconcileVerifiedMerge({
      pool,
      taskId: TASK_ID,
      verifyDirector: async () => null, verifyDelivery: async () => true,
      readIndependent,
      readPr,
      verifyCodingEvidence: () => true,
      terminalHook: vi.fn(),
    }))
      .resolves.toMatchObject({ status: 'completed', merge_sha: MERGE, replay: false });
    expect(readPr.mock.invocationCallOrder[0]).toBeLessThan(client.query.mock.invocationCallOrder[0]);
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO task_events'))).toBe(true);
  });

  it('returns the stored receipt on replay without reading GitHub or opening a transaction', async () => {
    const receipt = { contract_version: 'verified-merge-reconciliation/v1', task_id: TASK_ID, merge_sha: MERGE };
    const pool = {
      query: vi.fn(async () => ({ rows: [{ id: TASK_ID, status: 'completed', result: { verified_merge_reconciliation: receipt } }] })),
      connect: vi.fn(),
    };
    const readPr = vi.fn();
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, readPr }))
      .resolves.toEqual({ status: 'completed', merge_sha: MERGE, replay: true, receipt });
    expect(readPr).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('rolls back a changed snapshot without auditing or running the terminal hook', async () => {
    const task = {
      id: TASK_ID,
      status: 'failed',
      payload: {
        base_repo: 'perfectuser21/cecelia', base_sha: 'c'.repeat(40),
        error_details: { type: 'orphan_detected' },
      },
      result: { coding_pathway_verification: {
        pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106', head_sha: HEAD,
      } },
    };
    const client = {
      query: vi.fn(async sql => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.startsWith('UPDATE tasks')) return { rows: [], rowCount: 0 };
        throw new Error(`unexpected SQL: ${sql}`);
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [task] })),
      connect: vi.fn(async () => client),
    };
    const terminalHook = vi.fn();
    await expect(reconcileVerifiedMerge({
      pool,
      taskId: TASK_ID,
      verifyDirector: async () => null, verifyDelivery: async () => true,
      verifyCodingEvidence: () => true,
      readIndependent: () => ({ verdict: 'PASS' }),
      readPr: async () => ({
        url: 'https://github.com/perfectuser21/cecelia/pull/7106', state: 'MERGED', headRefOid: HEAD,
        mergedAt: '2026-12-01T10:40:49Z', mergeCommit: { oid: MERGE },
      }),
      terminalHook,
    })).rejects.toMatchObject({ code: 'VERIFIED_MERGE_SNAPSHOT_CHANGED' });
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      'BEGIN', expect.stringMatching(/^UPDATE tasks/), 'ROLLBACK',
    ]);
    expect(terminalHook).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledOnce();
  });

  it.each([
    ['non-orphan failure', { type: 'execution_failed' }, 'VERIFIED_MERGE_TASK_INELIGIBLE'],
    ['missing independent proof', { type: 'orphan_detected' }, 'VERIFIED_MERGE_EVIDENCE_INVALID'],
  ])('rejects %s before any terminal write', async (_label, errorDetails, code) => {
    const task = {
      id: TASK_ID,
      status: 'failed',
      payload: { base_repo: 'perfectuser21/cecelia', base_sha: 'c'.repeat(40), error_details: errorDetails },
      result: {
        coding_pathway_verification: {
          pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106', head_sha: HEAD,
        },
      },
    };
    const pool = { query: vi.fn(async () => ({ rows: [task] })), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({
      pool,
      taskId: TASK_ID,
      verifyDirector: async () => null, verifyDelivery: async () => true,
      verifyCodingEvidence: () => true,
      readIndependent: () => null,
    })).rejects.toMatchObject({ code });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['OPEN', HEAD],
    ['MERGED', 'e'.repeat(40)],
  ])('rejects GitHub state/head mismatch (%s)', async (state, observedHead) => {
    const task = {
      id: TASK_ID,
      status: 'failed',
      payload: {
        base_repo: 'perfectuser21/cecelia', base_sha: 'c'.repeat(40),
        error_details: { type: 'orphan_detected' },
      },
      result: { coding_pathway_verification: {
        pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106', head_sha: HEAD,
      } },
    };
    const pool = { query: vi.fn(async () => ({ rows: [task] })), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({
      pool,
      taskId: TASK_ID,
      verifyDirector: async () => null, verifyDelivery: async () => true,
      verifyCodingEvidence: () => true,
      readIndependent: () => ({ verdict: 'PASS' }),
      readPr: async () => ({
        url: 'https://github.com/perfectuser21/cecelia/pull/7106', state,
        headRefOid: observedHead, mergedAt: '2026-12-01T10:40:49Z', mergeCommit: { oid: MERGE },
      }),
    })).rejects.toMatchObject({ code: 'VERIFIED_MERGE_GITHUB_MISMATCH' });
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
