/**
 * dispatcher-circuit-harness-exempt — 熔断器豁免 harness_initiative
 *
 * 验收：
 * - case 1: harness_initiative + 熔断 OPEN → dispatched（不被拦截）
 * - case 2: dev task + 熔断 OPEN → circuit_breaker_open
 * - case 3: harness_initiative + 熔断 CLOSED → dispatched（正常路径不受影响）
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { canonicalRoutingReceipt, routedCodingPayload } from './helpers/routing-receipt-fixture.js';

const mockQuery = vi.fn();
const scopedAuthority = vi.hoisted(() => vi.fn());
vi.mock('../lib/managed-project-dispatch.js', async original => ({
  ...await original(), hasScopedManagedCodingAuthority: scopedAuthority,
}));
vi.mock('../db.js', () => ({
  default: {
    query: (...args) => mockQuery(...args),
    async connect() {
      return {release() {}, query: (sql, ...args) => {
        if (sql.includes('pg_try_advisory_xact_lock')) return Promise.resolve({rows:[{acquired:true}]});
        if (sql.includes('SELECT COUNT(*) FROM tasks')) return Promise.resolve({rows:[{count:'0'}]});
        if (sql.includes('AS project_peers')) return Promise.resolve({rows:[{project_peers:[]}]});
        return mockQuery(sql, ...args);
      }};
    },
  }
}));

vi.mock('../quota-cooling.js', () => ({
  isGlobalQuotaCooling: vi.fn(() => false),
  getQuotaCoolingState: vi.fn(() => ({ active: false })),
}));

vi.mock('../drain.js', async (original) => ({ ...await original(),
  isDraining: vi.fn(() => false),
  getDrainStartedAt: vi.fn(() => null),
}));

const mockTriggerCeceliaRun = vi.fn().mockResolvedValue({
  success: true,
  pid: 12345,
  runId: '11111111-1111-4111-8111-111111111111',
});
vi.mock('../executor.js', () => ({
  triggerCeceliaRun: (...args) => mockTriggerCeceliaRun(...args),
  checkCeceliaRunAvailable: vi.fn().mockResolvedValue({ available: true }),
  killProcessTwoStage: vi.fn(),
  getBillingPause: vi.fn(() => ({ active: false })),
  getActiveProcessCount: vi.fn(() => 0),
  MAX_SEATS: 12,
  INTERACTIVE_RESERVE: 2,
}));

vi.mock('../slot-allocator.js', () => ({
  calculateSlotBudget: vi.fn().mockResolvedValue({
    dispatchAllowed: true,
    taskPool: { budget: 5, available: 3 },
    user: { mode: 'absent', used: 0 },
    managedCoding: { available: true, running: 0, max: 5 },
  }),
  harnessSlotCheck: vi.fn().mockResolvedValue({
    allow: true,
    reason: null,
    containers: 0,
    inflight: 0,
    cap: { effective: 4, mem_cap: 4, acct_cap: 4, hard_cap: 4 },
    stale: false,
  }),
}));

vi.mock('../event-bus.js', () => ({ emit: vi.fn().mockResolvedValue(undefined) }));

const mockIsAllowed = vi.fn(() => true);
vi.mock('../circuit-breaker.js', () => ({
  isAllowed: (...args) => mockIsAllowed(...args),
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
vi.mock('../account-usage.js', () => ({
  proactiveTokenCheck: vi.fn().mockResolvedValue({ ok: true })
}));

vi.mock('../actions.js', () => ({
  updateTask: vi.fn().mockResolvedValue({ success: true }),
  createTask: vi.fn(),
}));

const mockSelectNextDispatchableTask = vi.fn();
vi.mock('../dispatch-helpers.js', () => ({
  selectNextDispatchableTask: (...args) => mockSelectNextDispatchableTask(...args),
  processCortexTask: vi.fn(),
}));

vi.mock('../pre-flight-check.js', () => ({
  preFlightCheck: vi.fn().mockResolvedValue({ passed: true, issues: [], suggestions: [] }),
  getPreFlightStats: vi.fn().mockResolvedValue({}),
  alertOnPreFlightFail: vi.fn().mockResolvedValue(undefined),
}));

// 让 SELECT * FROM tasks + UPDATE claimed_by 正常返回，使 dispatch 到达 triggerCeceliaRun
function makeHarnessQueryMock(taskId) {
  const task = {
    id: taskId,
    task_type: 'research',
    title: 'harness sprint',
    payload: {verification_transport:'openclaw-agent-v1'},
  };
  return (sql) => {
    if (/UPDATE tasks SET claimed_by/.test(sql)) {
      return Promise.resolve({ rows: [{ id: taskId }] });
    }
    if (/SELECT \* FROM tasks WHERE id/.test(sql)) {
      return Promise.resolve({ rows: [task] });
    }
    if (/FROM work_routing_receipts receipt/.test(sql)) {
      return Promise.resolve({ rows: [canonicalRoutingReceipt(task)] });
    }
    if (/count\(\*\)/i.test(sql) && /harness_initiative/.test(sql)) {
      return Promise.resolve({ rows: [{ n: 0 }] }); // cap not reached
    }
    return Promise.resolve({ rows: [] });
  };
}

describe('dispatcher circuit-breaker通用拒绝与队头阻塞恢复', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
    mockIsAllowed.mockReturnValue(true);
    mockTriggerCeceliaRun.mockResolvedValue({
      success: true,
      pid: 12345,
      runId: '11111111-1111-4111-8111-111111111111',
    });
  });

  it.each([true,false])('真实调查有服务端收据=%s，旧桥熔断时仅正式调查可进入原生执行', async authorized => {
    const id='70000000-0000-4000-8000-000000000005';
    const task={id,task_type:'research',status:'queued',title:'调查原请求',coding_investigation_selected:authorized,payload:{}};
    mockSelectNextDispatchableTask.mockReset().mockResolvedValueOnce(task).mockResolvedValue(null);
    mockQuery.mockImplementation(async sql=>{
      if(sql.includes('UPDATE tasks SET claimed_by'))return {rows:[{id}],rowCount:1};
      if(sql.includes('SELECT * FROM tasks WHERE id'))return {rows:[{...task,status:'in_progress'}]};
      return {rows:[]};
    });
    mockIsAllowed.mockReturnValue(false);
    const {dispatchNextTask}=await import('../dispatcher.js');
    const result=await dispatchNextTask([]);
    expect(result.dispatched).toBe(authorized);
    expect(mockTriggerCeceliaRun).toHaveBeenCalledTimes(authorized?1:0);
  });

  it.each([true, false])('已授权 Fleet 请求不计入旧桥的成功或失败，Worker 成功=%s', async success => {
    const id = '70000000-0000-4000-8000-000000000001';
    const task = {
      id,
      task_type: 'codex_dev',
      status: 'queued',
      title: '登记仓开发',
      payload: routedCodingPayload(id, {
        registered_coding: true,
        repo: 'example-product',
        base_repo: 'perfectuser21/example-product',
        base_ref: 'refs/heads/main',
        base_sha: 'a'.repeat(40),
        branch: 'cp-fixture-fleet',
        orchestrator: 'codex-bridge',
        routing_receipt_id: '70000000-0000-4000-8000-000000000002',
      }),
    };
    mockSelectNextDispatchableTask.mockReset().mockResolvedValueOnce(task).mockResolvedValue(null);
    mockQuery.mockImplementation(async sql => {
      if (sql.includes('UPDATE tasks SET claimed_by')) return { rows: [{ id }], rowCount: 1 };
      if (sql.includes('SELECT * FROM tasks WHERE id')) return { rows: [{ ...task, status: 'in_progress' }] };
      if (sql.includes('FROM work_routing_receipts receipt')) {
        return { rows: [{ ...canonicalRoutingReceipt(task), pipeline: 'agent_development',
          orchestrator: 'codex-bridge', impact_contract_required: false }] };
      }
      return { rows: [] };
    });
    scopedAuthority.mockResolvedValue(true);
    mockIsAllowed.mockReturnValue(false);
    mockTriggerCeceliaRun.mockResolvedValue({ success, executor: 'external-worker', runId: id,
      ...(success ? {} : { error: 'coding_worker_unavailable' }) });
    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);
    expect(mockTriggerCeceliaRun).toHaveBeenCalledTimes(1);
    expect(result.dispatched).toBe(success);
    expect(mockIsAllowed).not.toHaveBeenCalledWith('cecelia-run');
    const breaker = await import('../circuit-breaker.js');
    expect(breaker.recordFailure).not.toHaveBeenCalledWith('cecelia-run');
    expect(breaker.recordSuccess).not.toHaveBeenCalledWith('cecelia-run');
  });

  it('case 2: dev task + 熔断 OPEN → circuit_breaker_open', async () => {
    mockIsAllowed.mockReturnValue(false); // 熔断 OPEN

    // 让 atomic claim (UPDATE...RETURNING id) 成功，才能走到 circuit breaker 检查
    mockQuery.mockImplementation((sql) => {
      if (/UPDATE tasks SET claimed_by/.test(sql)) {
        return Promise.resolve({ rows: [{ id: 'task-dev-1' }] });
      }
      if (/SELECT \* FROM tasks WHERE id/.test(sql)) {
        return Promise.resolve({ rows: [{ id: 'task-dev-1', task_type: 'dev', title: 'dev task' }] });
      }
      return Promise.resolve({ rows: [] });
    });

    mockSelectNextDispatchableTask.mockResolvedValue({
      id: 'task-dev-1',
      task_type: 'dev',
      project_id: 'proj-1',
      title: 'dev task',
      created_at: '2026-07-16T00:00:00Z',
    });

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);

    expect(result.dispatched).toBe(false);
    expect(result.reason).toBe('circuit_breaker_open');
  });

  it('case 4: 熔断 OPEN 时队头是依赖 bridge 的任务 → 跳过它继续选下一候选，不许整轮放弃（09-29 队头阻塞：11 条秋米任务轮不到）', async () => {
    mockIsAllowed.mockReturnValue(false); // 熔断 OPEN
    const harnessQuery = makeHarnessQueryMock('task-harness-4');
    mockQuery.mockImplementation((sql) => {
      if (/UPDATE tasks SET claimed_by/.test(sql)) return Promise.resolve({ rows: [{ id: 'claimed' }] });
      return harnessQuery(sql);
    });
    mockSelectNextDispatchableTask
      .mockResolvedValueOnce({
        id: 'task-data-head', task_type: 'data', project_id: null, title: '依赖 bridge 的 P1 队头',
        created_at: '2026-09-29T00:58:00Z',
      })
      .mockResolvedValueOnce({
        id: 'task-harness-4', task_type: 'research', project_id: 'proj-4',
        title: 'harness sprint 4', payload: {verification_transport:'openclaw-agent-v1'},
      });

    const { dispatchNextTask } = await import('../dispatcher.js');
    const result = await dispatchNextTask([]);

    expect(result.reason).not.toBe('circuit_breaker_open');
    expect(result.dispatched).toBe(true);
    // 第二次选候选时必须把被熔断弹回的队头放进跳过列表，否则会原地打转
    expect(mockSelectNextDispatchableTask.mock.calls[1][1]).toContain('task-data-head');
  });

});
