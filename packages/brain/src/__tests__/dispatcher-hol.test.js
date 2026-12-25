/**
 * dispatcher-hol.test.js — Head-of-Line Blocking Fix
 *
 * 问题：队首 codex 任务（codex_dev/codex_qa/codex_test_gen）派不出时
 * dispatcher 直接返回 codex_pool_full，永远不尝试队列后面的 claude 类任务。
 *
 * 修复：检测到队首因 codex pool 不可用被阻塞时，跳过该任务继续找下一个
 * 可派发的非 codex 任务，最多跳过 MAX_SKIP_HEAD_FOR_BLOCKED=10 次。
 *
 * 验收：
 * - C1: 队首 codex task + codex pool 不可用 + 第二位 claude dev task → 派第二位
 * - C2: 队首 P0 codex task + codex pool 不可用 → 全停，不绕过 P0
 * - C3: skip cap 触发（全是 codex task + codex 不可用）→ reason='hol_skip_cap_exceeded'
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TICK_DISPATCH_EXCLUDED } from '../lib/task-type-registry.js';

vi.mock('os', async (importOriginal) => {
  const original = await importOriginal();
  return { default: { ...original.default, totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3 } };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()), execSync: vi.fn(() => ''), execFileSync: vi.fn(() => ''),
}));

const mockQuery = vi.fn();
vi.mock('../db.js', () => ({
  default: { query: (...args) => mockQuery(...args) }
}));

vi.mock('../quota-cooling.js', () => ({
  isGlobalQuotaCooling: vi.fn(() => false),
  getQuotaCoolingState: vi.fn(() => ({ active: false })),
}));

vi.mock('../drain.js', async (original) => ({ ...await original(),
  isDraining: vi.fn(() => false),
  getDrainStartedAt: vi.fn(() => null),
}));

vi.mock('../executor.js', () => ({
  triggerCeceliaRun: vi.fn().mockResolvedValue({ success: true, runId: 'run-hol-1', pid: 12345 }),
  checkCeceliaRunAvailable: vi.fn().mockResolvedValue({ available: true }),
  killProcessTwoStage: vi.fn(),
  getBillingPause: vi.fn(() => ({ active: false })),
  getActiveProcessCount: vi.fn(() => 0),
  getActiveProcesses: vi.fn(() => []),
  MAX_SEATS: 12,
  PHYSICAL_CAPACITY: 12,
  INTERACTIVE_RESERVE: 2,
  getEffectiveMaxSeats: vi.fn(() => 12),
  getBudgetCap: vi.fn(() => ({ physical: 12, effective: 12 })),
  checkServerResources: vi.fn(() => ({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } })),
}));

vi.mock('../fleet-resource-cache.js', () => ({
  getFleetStatus: vi.fn(() => []), getRemoteCapacity: vi.fn(() => ({ online: true, effectiveSlots: 2 })),
  getTotalEffectiveSlots: vi.fn(() => 12),
}));
vi.mock('../event-bus.js', () => ({ emit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../circuit-breaker.js', () => ({
  isAllowed: vi.fn(() => true),
  recordFailure: vi.fn(),
  recordSuccess: vi.fn(),
  getAllStates: vi.fn(() => ({})),
}));
vi.mock('../events/taskEvents.js', () => ({
  publishTaskStarted: vi.fn(),
  publishExecutorStatus: vi.fn(),
}));
vi.mock('../dispatch-stats.js', () => ({
  recordDispatchResult: vi.fn().mockResolvedValue(undefined),
  getDispatchStats: vi.fn().mockResolvedValue({}),
}));
// llm-capacity 必须 mock（issue 5167ef48 修复时发现的环境依赖雷）：不 mock 时真实
// getLlmCapacitySnapshot 会读宿主机 ~/.codex-team* auth 文件——本机 codex 可见时
// 引导员 L3 跨厂商把 dev 任务路由到 codex，撞上本测试的 codex 满池 fixture → C1 假红。
// 测试必须与宿主机凭据状态隔离。
vi.mock('../llm-capacity.js', () => ({
  CODEX_ACCOUNTS: [],
  getLlmCapacitySnapshot: vi.fn().mockResolvedValue(null),
  chooseGuidedExecutor: vi.fn(() => null),
  summarizeLlmCapacity: vi.fn(() => null),
}));

vi.mock('../account-usage.js', () => ({
  proactiveTokenCheck: vi.fn().mockResolvedValue({ ok: true }),
  getAccountUsage: vi.fn().mockResolvedValue({ account1: { account_id: 'account1', seven_day_pct: 0 } }),
}));

vi.mock('../actions.js', () => ({
  updateTask: vi.fn().mockResolvedValue({ success: true }),
  createTask: vi.fn(),
}));

vi.mock('../pre-flight-check.js', () => ({
  preFlightCheck: vi.fn().mockResolvedValue({ passed: true, issues: [], suggestions: [] }),
  getPreFlightStats: vi.fn().mockResolvedValue({}),
  alertOnPreFlightFail: vi.fn().mockResolvedValue(undefined),
}));

const mockSelectNextDispatchableTask = vi.fn();
vi.mock('../dispatch-helpers.js', () => ({
  selectNextDispatchableTask: (...args) => mockSelectNextDispatchableTask(...args),
  processCortexTask: vi.fn(),
}));

const mockPrepareToonflow = vi.fn();
vi.mock('../lib/toonflow-queued-base.js', async original => ({
  ...await original(),
  prepareQueuedToonflowCandidate: (...args) => mockPrepareToonflow(...args),
}));

vi.mock('../slot-allocator.js', async (importOriginal) => ({
  ...(await importOriginal()),
  harnessSlotCheck: vi.fn().mockResolvedValue({ allow: true, reason: 'ok', containers: 0, inflight: 0, cap: { effective: 4, mem_cap: 8, acct_cap: 4, hard_cap: 8 }, stale: false }),
  calculateSlotBudget: vi.fn(),
  shouldBypassBackpressure: vi.fn(() => false),
}));

vi.mock('../eviction.js', () => ({
  findEvictionCandidate: vi.fn(), requeueEvictedTask: vi.fn(),
}));

// ─── Helpers ────────────────────────────────────────────────────────────────
function makeSlotBudget({ codexAvailable = true } = {}) {
  return {
    dispatchAllowed: true,
    taskPool: { budget: 5, available: 3 },
    user: { mode: 'absent', used: 0 },
    managedCoding: { available: codexAvailable, running: codexAvailable ? 0 : 3, max: 3 },
    codex: { available: codexAvailable, running: codexAvailable ? 0 : 3, max: 3 },
    budgetState: { state: 'abundant' },
  };
}

function makeCodexTask(id = 'codex-1', priority = 'P1') {
  return { id, task_type: 'codex_dev', priority, title: `Codex task ${id}`, payload: {} };
}

function makeClaudeTask(id = 'claude-1', priority = 'P1') {
  return { id, task_type: 'research', priority, title: `Claude task ${id}`, payload: {}, project_id: null, created_at: '2026-07-16T00:00:00Z' };
}

function setupQueryMocks(dispatchedTaskId, taskType = 'research') {
  mockQuery.mockImplementation((sql) => {
    if (/\bcount\s*\(\s*\*\s*\)/i.test(sql)) {
      return Promise.resolve({ rows: [{ count: '0', independent_tasks: [] }] });
    }
    if (/UPDATE tasks.*pipeline_terminal_failure/.test(sql)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/UPDATE tasks SET claimed_by/.test(sql)) {
      return Promise.resolve({ rows: [{ id: dispatchedTaskId }] });
    }
    if (/SELECT id, title FROM tasks.*task_type/.test(sql)) {
      return Promise.resolve({ rows: [] });
    }
    if (/SELECT \* FROM tasks WHERE id/.test(sql)) {
      return Promise.resolve({ rows: [{ id: dispatchedTaskId, task_type: taskType, payload: {}, priority: 'P1', title: 'dispatch task' }] });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

describe('dispatcher HOL blocking fix', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockSelectNextDispatchableTask.mockReset();

    const { checkServerResources } = await import('../executor.js');
    const { getRemoteCapacity } = await import('../fleet-resource-cache.js');
    const { getAccountUsage } = await import('../account-usage.js');

    checkServerResources.mockReturnValue({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } });
    getRemoteCapacity.mockReturnValue({ online: true, effectiveSlots: 2 });
    getAccountUsage.mockResolvedValue({ account1: { account_id: 'account1', seven_day_pct: 0 } });
  });

  it.each([undefined, { available: true, running: null, max: 5 }])('受管占用未知时不能借用旧池 %j', async managedCoding => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { dispatchNextTask } = await import('../dispatcher.js');
    calculateSlotBudget.mockResolvedValue({ ...makeSlotBudget(), managedCoding });
    const task = makeCodexTask('unknown-budget', 'P0');
    setupQueryMocks(task.id, task.task_type);
    mockSelectNextDispatchableTask.mockResolvedValueOnce(task);
    expect(await dispatchNextTask([])).toMatchObject({ dispatched: false, reason: 'codex_pool_full' });
  });

  it.each(['code_review', 'research'])('%s 显式 Codex 不借用受管编程预算', async task_type => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { dispatchNextTask } = await import('../dispatcher.js');
    calculateSlotBudget.mockResolvedValue(makeSlotBudget({ codexAvailable: false }));
    const task = { ...makeClaudeTask('other-channel', 'P0'), task_type, payload: { executor: 'codex' } };
    setupQueryMocks(task.id, task_type);
    mockSelectNextDispatchableTask.mockResolvedValueOnce(task);
    expect(await dispatchNextTask([])).toMatchObject({ dispatched: true, task_id: task.id });
  });

  it('旧 Claude 额度满时仍可派发有空位的 Codex 任务', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');

    calculateSlotBudget.mockResolvedValue(makeSlotBudget({ codexAvailable: true }));

    mockSelectNextDispatchableTask.mockResolvedValueOnce(makeCodexTask('codex-available', 'P1'));
    setupQueryMocks('codex-available', 'codex_dev');

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);
    expect(result.dispatched).toBe(true);
    expect(result.task_id).toBe('codex-available');
    const { triggerCeceliaRun } = await import('../executor.js');
    expect(triggerCeceliaRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'codex-available', task_type: 'codex_dev' }), { drainAdmission: expect.any(Symbol) });
  });

  it('主 Worker 有空位时，受管 codex_dev 不受旧 Codex 池的满额阻塞', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    calculateSlotBudget.mockResolvedValue({ ...makeSlotBudget({ codexAvailable: false }),
      managedCoding: { available: true, running: 0, max: 1 } });
    const coding = makeCodexTask('managed-coding-slot');
    mockSelectNextDispatchableTask.mockResolvedValueOnce(coding).mockResolvedValueOnce(null);
    setupQueryMocks(coding.id, 'codex_dev');
    const { dispatchNextTask } = await import('../dispatcher.js');
    expect(await dispatchNextTask([])).toMatchObject({ dispatched: true, task_id: coding.id });
  });

  it('通用池已满时，只在主 Worker 有实际槽位的情况下查受管编码候选', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    calculateSlotBudget.mockResolvedValue({ ...makeSlotBudget({ codexAvailable: false }), dispatchAllowed: false,
      managedCoding: { available: true, running: 0, max: 1 } });
    const candidate = makeCodexTask('managed-coding-isolated-pool');
    mockSelectNextDispatchableTask.mockResolvedValue(candidate);
    setupQueryMocks(candidate.id, 'codex_dev');
    const { dispatchNextTask } = await import('../dispatcher.js');
    expect(await dispatchNextTask([])).toMatchObject({ dispatched: true, task_id: candidate.id });
    expect(mockSelectNextDispatchableTask.mock.calls.at(-1)[2].onlyTaskTypes).toContain('codex_dev');
  });

  it('普通派单在受管开发位恢复时先检查容量暂停的原任务', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { dispatchNextTask } = await import('../dispatcher.js');
    mockSelectNextDispatchableTask.mockResolvedValue(null);
    setupQueryMocks('none');
    const recoveryRead = () => mockQuery.mock.calls.filter(([sql]) => sql.includes("t.status = 'paused'") && sql.includes('t.status_history->-1'));
    for (const max of [0, 1]) {
      calculateSlotBudget.mockResolvedValue({ ...makeSlotBudget(), managedCoding: { available: max > 0, running: 0, max } });
      await dispatchNextTask([]);
      expect(recoveryRead()).toHaveLength(max);
    }
  });

  it('真实槽位预算链路：旧 Claude 满额不挡 Codex，机器无槽时仍拒绝', async () => {
    const actual = await vi.importActual('../slot-allocator.js');
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { checkServerResources, triggerCeceliaRun } = await import('../executor.js');

    const { getRemoteCapacity } = await import('../fleet-resource-cache.js');
    const { getAccountUsage } = await import('../account-usage.js');
    actual._resetSlotBuffer();
    calculateSlotBudget.mockImplementation(actual.calculateSlotBudget);
    getAccountUsage.mockResolvedValue({ account1: { account_id: 'account1', seven_day_pct: 100, seven_day_sonnet_pct: 100 } });

    mockSelectNextDispatchableTask.mockImplementation(async (_goalIds, _skip, options) =>
      options?.onlyTaskTypes ? null : makeCodexTask('codex-real-budget', 'P1'));
    setupQueryMocks('codex-real-budget', 'codex_dev');
    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);
    expect(result.dispatched).toBe(true);
    expect(triggerCeceliaRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'codex-real-budget', task_type: 'codex_dev' }), { drainAdmission: expect.any(Symbol) });

    actual._resetSlotBuffer();
    checkServerResources.mockReturnValue({ effectiveSlots: 0, metrics: { max_pressure: 1 } });
    getRemoteCapacity.mockReturnValue(null);
    const stopped = await actual.calculateSlotBudget();
    expect(stopped.dispatchAllowed).toBe(false);
  });

  it('C1: 队首 codex task (P1) + codex pool 满 + 第二位 Claude task → 跳过队首并派发', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    calculateSlotBudget.mockResolvedValue(makeSlotBudget({ codexAvailable: false }));

    const codexTask = makeCodexTask('codex-hol-1', 'P1');
    const claudeTask = makeClaudeTask('claude-hol-1', 'P1');

    // 第一次返回 codex task，第二次（含 skipIds）返回 dev task
    mockSelectNextDispatchableTask
      .mockResolvedValueOnce(codexTask)
      .mockResolvedValueOnce(claudeTask);

    setupQueryMocks('claude-hol-1');

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);

    expect(result.dispatched).toBe(true);
    expect(result.task_id).toBe('claude-hol-1');

    // 验证 selectNextDispatchableTask 调用了两次
    expect(mockSelectNextDispatchableTask).toHaveBeenCalledTimes(2);
    // 第二次调用时 skipIds 含 codex-hol-1
    const secondCallArgs = mockSelectNextDispatchableTask.mock.calls[1];
    expect(secondCallArgs[1]).toContain('codex-hol-1');
  });

  it('C2: 队首 P0 codex task + codex pool 满 → 全停，不绕过 P0', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    calculateSlotBudget.mockResolvedValue(makeSlotBudget({ codexAvailable: false }));
    // 已退役的 Claude 满额不得抢先阻塞 Codex；Codex 池自身的上限仍生效。

    const p0CodexTask = makeCodexTask('codex-p0-1', 'P0');

    mockSelectNextDispatchableTask.mockResolvedValue(p0CodexTask);

    // Claim succeeds so we reach step 3d codex pool check
    mockQuery.mockImplementation((sql) => {
      if (/UPDATE tasks.*pipeline_terminal_failure/.test(sql)) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (/UPDATE tasks SET claimed_by/.test(sql)) {
        return Promise.resolve({ rows: [{ id: 'codex-p0-1' }] });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);

    expect(result.dispatched).toBe(false);
    // P0 不绕过：返回 codex_pool_full（不继续找下一个）
    expect(result.reason).toBe('codex_pool_full');
  });

  it('C3: 全部候选是 P1 codex tasks + codex 不可用 → skip cap 触发, reason=hol_skip_cap_exceeded', async () => {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    calculateSlotBudget.mockResolvedValue(makeSlotBudget({ codexAvailable: false }));

    // 每次都返回新的 codex task（12 个 > cap=10）
    let callCount = 0;
    mockSelectNextDispatchableTask.mockImplementation(async () => {
      callCount++;
      if (callCount <= 12) {
        return makeCodexTask(`codex-cap-${callCount}`, 'P1');
      }
      return null;
    });

    // Each codex task claim succeeds so we reach step 3d HOL check
    mockQuery.mockImplementation((sql) => {
      if (/UPDATE tasks.*pipeline_terminal_failure/.test(sql)) {
        return Promise.resolve({ rows: [], rowCount: 0 });
      }
      if (/UPDATE tasks SET claimed_by/.test(sql)) {
        return Promise.resolve({ rows: [{ id: 'any-codex-task' }] });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);

    expect(result.dispatched).toBe(false);
    expect(result.reason).toBe('hol_skip_cap_exceeded');
  });
});

describe('机群硬资源关闭不驱逐既有任务', () => {
  it('高优排队且所有机器不可用时既不kill也不回队', async () => {
    vi.clearAllMocks();
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { findEvictionCandidate, requeueEvictedTask } = await import('../eviction.js');
    const { killProcessTwoStage, triggerCeceliaRun } = await import('../executor.js');
    calculateSlotBudget.mockResolvedValue({
      ...makeSlotBudget({ codexAvailable: false }),
      dispatchAllowed: false, resourceAdmissionBlocked: true,
      resources: { effectiveSlots: 0 }, taskPool: { budget: 0, available: 0 },
    });
    mockQuery.mockImplementation(async () => ({ rows: [{ priority: 'P0' }] }));
    findEvictionCandidate.mockResolvedValue({ taskId: 'running-low', priority: 'P2', pgid: 123, score: 1 });
    killProcessTwoStage.mockResolvedValue({ killed: false });
    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);
    expect(killProcessTwoStage).not.toHaveBeenCalled();
    expect(findEvictionCandidate).not.toHaveBeenCalled();
    expect(requeueEvictedTask).not.toHaveBeenCalled();
    expect(triggerCeceliaRun).not.toHaveBeenCalled();
    expect(result).toMatchObject({ dispatched: false, reason: 'resource_unavailable', actions: [] });
  });
});

describe('正式 Toonflow 派发接住更新后的队列回执', () => {
  it.each(['normal', 'stale', 'pre-worker-error', 'unknown-worker-error'])('只用新基线和新收据原子 claim，通过实际 Worker 入口 (%s)', async mode => {
    vi.clearAllMocks();
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const { triggerCeceliaRun, checkCeceliaRunAvailable } = await import('../executor.js');
    const { isAllowed } = await import('../circuit-breaker.js');
    isAllowed.mockImplementation(key => key !== 'cecelia-run');
    const { updateTask } = await import('../actions.js');
    const { dispatchNextTask } = await import('../dispatcher.js');
    const id = '5371c37d-230a-48b1-94a6-a2a9f00230eb', branch = 'cp-original-toonflow-queue';
    const task = { ...makeCodexTask(id), payload: {
      repo: 'zenithjoy-toonflow', base_repo: 'perfectuser21/zenithjoy-toonflow', base_ref: 'refs/heads/master',
      branch, base_sha: 'a'.repeat(40), map_scope: ['toonflow_managed_coding'], change_kind: 'bugfix',
      work_kind: 'coding_mutation', routing_receipt_id: 'b78e2101-d4aa-4fab-a23e-3f7d2dac1b10',
    } };
    const payload = { ...task.payload, base_sha: 'b'.repeat(40), routing_receipt_id: '86268b52-52a8-49d9-b055-7f616f2a9a5c' };
    const receipt = { id: payload.routing_receipt_id, task_id: id, router_version: 'work-router-v1', work_kind: 'coding_mutation',
      canonical_task_type: 'codex_dev', pipeline: 'agent_development', orchestrator: 'codex-bridge',
      impact_contract_required: false, change_kind: 'bugfix', repo: payload.repo, map_scope: payload.map_scope,
      map_scope_validation_version: 'active-business-node-v1',
      evidence: { branch, base_sha: payload.base_sha, base_ref: payload.base_ref } };
    calculateSlotBudget.mockResolvedValue(makeSlotBudget());
    mockPrepareToonflow.mockResolvedValue({ payload });
    mockSelectNextDispatchableTask.mockResolvedValueOnce(task).mockResolvedValue(null);
    setupQueryMocks(id, 'codex_dev');
    const fallback = mockQuery.getMockImplementation();
    const claimStamp = '2026-12-05 02:00:00.123456+00';
    mockQuery.mockImplementation((sql, params) => {
      if (sql.includes('UPDATE tasks SET claimed_by = $1')) return { rows: [{ id, claim_stamp: claimStamp }] };
      if (sql.includes('SELECT * FROM tasks WHERE id')) {
        if (mode === 'pre-worker-error') throw Error('fixture preparation transient failure');
        return { rows: [{ ...task, status: 'in_progress', payload }] };
      }
      if (sql.includes('AS has_any_run')) return { rows: [{ has_any_run: false }] };
      if (sql.includes("UPDATE tasks SET status='queued', claimed_by=NULL")) return { rowCount: 1 };
      if (sql.includes('SELECT receipt.*')) return { rows: [receipt] };
      return fallback(sql, params);
    });
    if (mode === 'stale') triggerCeceliaRun.mockResolvedValueOnce({ success: false, reason: 'toonflow_dispatch_claim_unconfirmed', beforeWorker: true });
    if (mode === 'unknown-worker-error') triggerCeceliaRun.mockRejectedValueOnce(Error('fixture unknown transport failure'));
    expect(await dispatchNextTask(null)).toMatchObject({ dispatched: mode === 'normal', task_id: id });
    const restores = mockQuery.mock.calls.filter(([sql]) => sql.includes("UPDATE tasks SET status='queued', claimed_by=NULL"));
    expect(restores).toHaveLength(mode === 'pre-worker-error' ? 1 : 0);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('UPDATE tasks SET claimed_by = NULL'))).toBe(false);
    expect(updateTask).not.toHaveBeenCalledWith({ task_id: id, status: 'queued' });
    const [claim, values] = mockQuery.mock.calls.find(([sql]) => sql.includes('UPDATE tasks SET claimed_by = $1'));
    expect(claim).toContain("status = 'queued' AND payload IS NOT DISTINCT FROM $3::jsonb");
    expect(values.slice(1)).toEqual([id, payload, TICK_DISPATCH_EXCLUDED]);
    expect(updateTask).toHaveBeenCalledWith({ task_id: id, status: 'in_progress' }, { toonflowDispatchClaim: {
      claimer: values[0], claimStamp, receiptId: payload.routing_receipt_id, baseSha: payload.base_sha,
    } });
    expect(checkCeceliaRunAvailable).not.toHaveBeenCalled();
    if (mode === 'pre-worker-error') {
      expect(triggerCeceliaRun).not.toHaveBeenCalled();
      expect(restores[0][1]).toEqual([id, payload, values[0], claimStamp, payload.routing_receipt_id, payload.base_sha, null]);
    } else {
      expect(triggerCeceliaRun).toHaveBeenCalledWith(expect.objectContaining({ id, payload }), expect.objectContaining({
        toonflowDispatchClaim: { claimer: values[0], claimStamp, receiptId: payload.routing_receipt_id, baseSha: payload.base_sha },
      }));
    }
  });
});
