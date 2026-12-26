import { describe, expect, it, vi } from 'vitest';
import { managedDeliveryEventType, reconcileVerifiedMerge } from '../verified-merge-reconciliation.js';

const TASK_ID = '3009e535-bedc-4c50-b3a6-f58ea6a7dbae';
const HEAD = 'adf3a085d949ef50b4802aaefec3355bda7bcc28';
const MERGE = 'a6cf608d4af99354004835acb27c569c2cff8c15';

describe('verified merge reconciliation', () => {
  it.each([
    ['VERIFIED_MERGE_MANAGED_CONFLICT', 'managed_delivery_rejected'],
    ['VERIFIED_MERGE_EVIDENCE_INVALID', 'managed_delivery_rejected'],
    ['DIRECTOR_HANDOFF_EVIDENCE_MISSING', 'managed_delivery_rejected'],
    ['VERIFIED_MERGE_MANAGED_EXIT_PENDING', 'managed_delivery_deferred'],
    ['VERIFIED_MERGE_MANAGED_CALLBACK_PENDING', 'managed_delivery_deferred'],
    ['DIRECTOR_READBACK_UNAVAILABLE', 'managed_delivery_deferred'],
  ])('事务回滚后的 %s 保留永久/暂态分类', (code, eventType) => {
    expect(managedDeliveryEventType({ code })).toBe(eventType);
  });
  const managedTask = () => ({
    id: TASK_ID, status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
    claimed_by: 'brain-tick-7', claimed_at: '2026-12-26T01:00:00.000Z',
    payload: { current_run_id: '11111111-1111-4111-8111-111111111111', branch: 'cp-managed', director_request: true,
      base_repo: 'perfectuser21/cecelia', base_sha: 'c'.repeat(40) },
    result: { ship_candidate: { schema_version: 1, stage: 'candidate', task_id: TASK_ID,
      actor: 'brain-tick-7', current_run_id: '11111111-1111-4111-8111-111111111111',
      repo: 'perfectuser21/cecelia', pr_url: 'https://github.com/perfectuser21/cecelia/pull/7106',
      pr_number: 7106, head_sha: HEAD, pr_state: 'OPEN', merged: false } },
  });

  it('受管交付只接受原执行链身份，拒绝时追加稳定原因且不打开终态事务', async () => {
    const task = managedTask();
    task.claimed_by = '';
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_TASK_INELIGIBLE' });
    expect(pool.query.mock.calls[1][0]).toContain('managed_delivery_rejected');
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('未处理 callback 作为有界暂态保留原单，待 callback 落账后重试', async () => {
    const task = managedTask();
    const launch = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id: TASK_ID,
      run_id: task.payload.current_run_id, repo: 'perfectuser21/cecelia', branch: task.payload.branch,
      machine_id: 'us-mac-m4', account_id: 'team6' };
    const receipt = { ...launch, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1,
      claimed_by: task.claimed_by, claimed_at: task.claimed_at, retry_safe: false,
      observed_at: '2026-12-26T01:01:00.000Z', signal: null };
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [{ claim_epoch: task.claimed_at, launch, receipt, other_run: false, callback_pending: true,
        stopped: false, lease_conflict: false }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_CALLBACK_PENDING' });
    expect(pool.query.mock.calls[2][1][1]).toBe('managed_delivery_deferred');
    expect(JSON.parse(pool.query.mock.calls[2][1][2])).toEqual({ code: 'VERIFIED_MERGE_MANAGED_CALLBACK_PENDING' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('退出回执尚未落账时保持可重试，且初始快照保留微秒领取纪元', async () => {
    const task = managedTask();
    task.claimed_at = '2026-12-26 01:00:00.123456+00';
    const launch = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id: TASK_ID,
      run_id: task.payload.current_run_id, repo: 'perfectuser21/cecelia', branch: task.payload.branch,
      machine_id: 'us-mac-m4', account_id: 'team6' };
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [{ claim_epoch: task.claimed_at, launch, receipt: null, other_run: false,
        callback_pending: false, stopped: false, lease_conflict: false }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };

    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EXIT_PENDING' });
    expect(pool.query.mock.calls[0][0]).toContain('claimed_at::text AS claimed_at');
    expect(pool.query.mock.calls[2][1][1]).toBe('managed_delivery_deferred');
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('停止或执行权冲突落一次永久拒绝，供同一收割器退出候选', async () => {
    const task = managedTask();
    const launch = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id: TASK_ID,
      run_id: task.payload.current_run_id, repo: 'perfectuser21/cecelia', branch: task.payload.branch,
      machine_id: 'us-mac-m4', account_id: 'team6' };
    const receipt = { ...launch, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1,
      claimed_by: task.claimed_by, claimed_at: task.claimed_at, retry_safe: false,
      observed_at: '2026-12-26T01:01:00.000Z', signal: null };
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [{ claim_epoch: task.claimed_at, launch, receipt, other_run: false,
        callback_pending: false, stopped: true, lease_conflict: false }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_CONFLICT' });
    expect(pool.query.mock.calls[2][0]).toContain('managed_delivery_rejected');
    expect(JSON.parse(pool.query.mock.calls[2][1][1])).toMatchObject({ stopped: true });
  });

  it('非 Director 原单不能取得受保护续接授权', async () => {
    const task = managedTask();
    delete task.payload.director_request;
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_TASK_INELIGIBLE' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('缺少签名 inspect 协议字段的退出记录不构成真实退出凭据', async () => {
    const task = managedTask();
    const launch = { schema_version: 'fleet-coding-start/v1', status: 'accepted', task_id: TASK_ID,
      run_id: task.payload.current_run_id, repo: 'perfectuser21/cecelia', branch: task.payload.branch,
      machine_id: 'us-mac-m4', account_id: 'team6' };
    const receipt = { ...launch, exit_code: 1, claimed_by: task.claimed_by, claimed_at: task.claimed_at,
      retry_safe: false, observed_at: '2026-12-26T01:01:00.000Z', signal: null };
    const pool = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [task] })
      .mockResolvedValueOnce({ rows: [{ claim_epoch: task.claimed_at, launch, receipt, other_run: false,
        callback_pending: false, stopped: false, lease_conflict: false }] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }), connect: vi.fn() };
    await expect(reconcileVerifiedMerge({ pool, taskId: TASK_ID, managedDelivery: true }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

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
