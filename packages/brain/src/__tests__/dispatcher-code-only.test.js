import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockQuery = vi.fn();
const mockTaskEvent=vi.fn(async()=>{});
vi.mock('../lib/task-event-log.js',()=>({recordTaskEventSafe:(...args)=>mockTaskEvent(...args)}));
vi.mock('../db.js', () => ({ default: { query: (...args) => mockQuery(...args) } }));

vi.mock('../routing/qiumi-router.js', () => ({
  routeQiumiTask: vi.fn(),
  persistDecision: vi.fn().mockResolvedValue(undefined),
}));

let _drain = false;
let _cooling = false;
let _fleet = [{id:'us-mac-m4',online:true,pressure:0.2}];
const mockScriptDispatch = vi.fn(async()=>({outcome:'proceed'}));
vi.mock('../script-executor.js',()=>({dispatchScriptTask:(...args)=>mockScriptDispatch(...args),SCRIPT_BREAKER_KEY:'script'}));
import * as fleet from "../fleet-resource-cache.js";
import { seedExecutionDirectoryFixture } from "./helpers/execution-directory-fixture.js";
const mockTriggerCeceliaRun = vi.fn(async () => ({ success: true, runId: 'r' }));
vi.mock('../executor.js', () => ({
  triggerCeceliaRun: (...args) => mockTriggerCeceliaRun(...args),
  checkCeceliaRunAvailable: vi.fn(async () => ({ available: true })),
  killProcessTwoStage: vi.fn(async () => ({ killed: false })),
  getBillingPause: () => ({ active: false }),
}));

vi.mock('../dispatch-stats.js', () => ({
  recordDispatchResult: vi.fn().mockResolvedValue(undefined),
  getDispatchStats: vi.fn().mockResolvedValue({}),
  DISPATCH_STATS_KEY: 'dispatch_stats',
}));

const mockUpdateTask = vi.fn(async () => ({ success: true }));
vi.mock('../actions.js', () => ({ updateTask: (...args) => mockUpdateTask(...args) }));

// 候选池按队列顺序；正规 codeOnly SQL 已负责限定代码类型。
let _candidatePool = [];
const mockSelectNextDispatchableTask = vi.fn(async (goalIds, excludeIds = [], options = {}) => {
  const only = options?.onlyTaskTypes;
  return _candidatePool.find((c) => (
    !excludeIds.includes(c.id) && (!options.codeOnly || c.task_type === 'script_run') && (!Array.isArray(only) || only.length === 0 || only.includes(c.task_type))
  )) || null;
});
vi.mock('../dispatch-helpers.js', () => ({
  selectNextDispatchableTask: (...args) => mockSelectNextDispatchableTask(...args),
  processCortexTask: vi.fn(async () => ({ dispatched: false })),
}));

vi.mock('../quota-cooling.js', () => ({ isGlobalQuotaCooling: () => _cooling, getQuotaCoolingState: () => ({ until: null }) }));
vi.mock('../drain.js', async (original) => ({ ...await original(), isDraining: () => _drain, getDrainStartedAt: () => null }));

// 默认总闸关着：池满（budget 4 / used 4）
const closedBudget = () => ({
  dispatchAllowed: false,
  resourceAdmissionBlocked: false,
  taskPool: { budget: 4, used: 4, available: 0 },
  user: { mode: 'solo' },
  codex: { available: false, running: 0, max: 0 },
  budgetState: { state: 'abundant' },
});
let _budget = closedBudget();
vi.mock('../slot-allocator.js', () => ({
  harnessSlotCheck: vi.fn().mockResolvedValue({ allow: true, reason: 'ok' }),
  calculateSlotBudget: async () => _budget,
  shouldBypassBackpressure: () => false,
}));
vi.mock('../event-bus.js', () => ({ emit: vi.fn(async () => {}) }));
vi.mock('../circuit-breaker.js', () => ({
  isAllowed: () => true,
  recordFailure: vi.fn(async () => {}),
  recordSuccess: vi.fn(async () => {}),
}));
vi.mock('../events/taskEvents.js', () => ({ publishTaskStarted: vi.fn() }));
vi.mock('../guidance.js', () => ({ getGuidance: async () => null }));
vi.mock('../alertness/index.js', () => ({ canDispatch: () => true }));
vi.mock('../recovery-loop.js', () => ({ startRecoveryLoop: vi.fn(), stopRecoveryLoop: vi.fn() }));
vi.mock('../capability-probe.js', () => ({ startProbeLoop: vi.fn() }));
vi.mock('../tick-stats.js', () => ({ recordTickExecution: vi.fn(async () => {}), incrementActionsToday: vi.fn(async () => {}) }));
vi.mock('../account-usage.js', () => ({ proactiveTokenCheck: vi.fn(async () => {}) }));

vi.mock('../pre-flight-check.js', () => ({
  preFlightCheck: async () => ({ passed: true, issues: [], suggestions: [] }),
  alertOnPreFlightFail: vi.fn(async () => {}),
  getPreFlightStats: async () => ({}),
  PRE_FLIGHT_ALERT_THRESHOLD: 3,
}));
vi.mock('../dispatch-dedup.js', () => ({ findDuplicateSibling: vi.fn(async () => null) }));

import { routeQiumiTask } from '../routing/qiumi-router.js';
import { buildQiumiSource } from '../lib/qiumi-source.js';
import { runTickSafe } from '../tick-loop.js';
import { resetTickStateForTests } from '../tick-state.js';
import { dispatchNextTask } from '../dispatcher.js';

const now = new Date().toISOString();
const qiumi = { id: 'q1', task_type: 'qiumi_task', status: 'queued', priority: 'P2', title: '给张三发个私信确认收货地址', created_at: now };
const normal = { id: 'd1', task_type: 'data', status: 'queued', priority: 'P0', title: '普通数据任务', created_at: now };
const codeTask={id:'code1',task_type:'script_run',status:'queued',priority:'P2',created_at:now,title:'手机巡查',payload:{host:'mmv',cmd:'true',timeout_sec:30,runtime_requires_llm:false,workflow_id:'12345678-1234-1234-1234-123456789012'}};
const fullRow = { ...qiumi, payload: { qiumi_source: buildQiumiSource({ title: qiumi.title }) } };

/** 按 SQL 形状回答，不靠调用次序 */
function wireQueries() {
  mockQuery.mockImplementation(async (sql, params) => {
    if (/UPDATE tasks SET claimed_by = \$1/.test(sql)) return { rows: [{ id: params[1] }] };
    if (/SELECT \* FROM tasks WHERE id = \$1/.test(sql)) return { rows: [_candidatePool.find(task => task.id === params[0]) ?? fullRow] };
    if (/count\(\*\)::int AS n FROM tasks/.test(sql) && /openclaw-agent/.test(sql)) return { rows: [{ n: 0 }] };
    return { rows: [] };
  });
}

const selectOptions = () => mockSelectNextDispatchableTask.mock.calls.map(([, , options]) => options);

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.spyOn(fleet, "getFleetStatus").mockImplementation(() => _fleet);
  mockQuery.mockReset();
  _candidatePool = [];
  _budget = closedBudget();
  wireQueries();
  // 让流程在「标 in_progress」处就地返回，用例到此为止
  mockUpdateTask.mockResolvedValue({ success: true });
  _drain=false;_cooling=false;_fleet=[{id:'us-mac-m4',online:true,pressure:0.2}];
  mockScriptDispatch.mockResolvedValue({outcome:'proceed'});
  routeQiumiTask.mockResolvedValue({ outcome: 'agent', model: 'm', runId: 'r1', payloadPatch: {} });
});

describe('受控代码选择不使用 AI 预算',()=>{
 it('AI 池满仍实际派发一条明确代码任务',async()=>{
  _candidatePool=[codeTask];const result=await dispatchNextTask(null,{codeOnly:true});
  expect(result.dispatched).toBe(true);expect(mockScriptDispatch).toHaveBeenCalledTimes(1);
  expect(mockSelectNextDispatchableTask.mock.calls[0][2]).toMatchObject({codeOnly:true});
 });
 it('配额冷却不影响代码入口',async()=>{_cooling=true;_candidatePool=[codeTask];expect((await dispatchNextTask(null,{codeOnly:true})).dispatched).toBe(true);});
 it('全局停止仍阻止代码任务',async()=>{_drain=true;_candidatePool=[codeTask];expect((await dispatchNextTask(null,{codeOnly:true})).reason).toBe('draining');expect(mockScriptDispatch).not.toHaveBeenCalled();});
 it('目标机器离线保持不执行',async()=>{_fleet=[{id:'us-mac-m4',online:false,pressure:1}];_candidatePool=[codeTask];expect((await dispatchNextTask(null,{codeOnly:true})).dispatched).toBe(false);expect(mockScriptDispatch).not.toHaveBeenCalled();});
 it('目标实际 CPU 满保持不执行',async()=>{_fleet=[{id:'us-mac-m4',online:true,pressure:0.96}];_candidatePool=[codeTask];expect((await dispatchNextTask(null,{codeOnly:true})).dispatched).toBe(false);expect(mockScriptDispatch).not.toHaveBeenCalled();});
 it('过期健康报告给出明确队列原因且不点火',async()=>{_fleet=[{id:'us-mac-m4',online:false,pressure:1,admission_reason:'worker_health_stale'}];_candidatePool=[codeTask];await dispatchNextTask(null,{codeOnly:true});expect(mockTaskEvent.mock.calls[0][3].reason).toBe('worker_health_stale');expect(mockScriptDispatch).not.toHaveBeenCalled();});
 it('普通任务在池满时仍不得派发',async()=>{_candidatePool=[normal];expect((await dispatchNextTask(null)).reason).toBe('pool_c_full');expect(mockScriptDispatch).not.toHaveBeenCalled();});
});

it('本轮已成功的任务即使再次可见也不重复执行', async () => {
  _candidatePool = [codeTask, { ...codeTask, id: 'code2' }];
  await dispatchNextTask(null, { codeOnly: true, excludeTaskIds: [codeTask.id] });
  expect(mockScriptDispatch).toHaveBeenCalledTimes(1);
  expect(mockScriptDispatch.mock.calls[0][0].id).toBe('code2');
});

it('自动 KR 查询要求排除确定性脚本', async () => {
  _budget.dispatchAllowed = true;
  await dispatchNextTask(['g1'], { excludeCode: true });
  expect(selectOptions()).toContainEqual(expect.objectContaining({ excludeCode: true }));
});

it('补位时池满只探测独立容量，不触发驱逐', async () => {
  const result = await dispatchNextTask(['g1'], { excludeCode: true, excludeTaskIds: ['done'] });
  expect(result.reason).toBe('pool_c_full');
  expect(mockSelectNextDispatchableTask.mock.calls[0][1]).toEqual(['done']);
  expect(mockQuery.mock.calls.some(([sql]) => sql.includes('SELECT priority FROM tasks'))).toBe(false);
});

it('自动补位经真实派发器逐单检查主机压力，第三单不点火', async () => {
  resetTickStateForTests();
  vi.stubEnv('CECELIA_TICK_HARD_OFF', '0');
  try {
    _candidatePool = ['one', 'two', 'three'].map(id => ({ ...codeTask, id }));
    mockScriptDispatch.mockImplementation(async task => {
      if (task.id === 'two') _fleet[0].pressure = 0.99;
      return { outcome: 'proceed' };
    });
    await runTickSafe('loop');
    expect(mockScriptDispatch.mock.calls.map(([task]) => task.id)).toEqual(['one', 'two']);
    expect(mockTaskEvent).toHaveBeenCalledWith(expect.anything(), 'three', 'script_host_resource_wait',
      expect.objectContaining({ reason: 'host_pressure' }));
  } finally {
    vi.unstubAllEnvs();
    resetTickStateForTests();
  }
});

describe('代码调度复核目标机压力', () => {
  const host = 'us-mac-m4';
  const probe = vi.fn();
  const dispatch = () => dispatchNextTask(null, { codeOnly: true });

  function report(cpu, memory = 40, observed_at = new Date().toISOString()) {
    return { ok: true, json: async () => ({
      schema_version: 'fleet-node-health/v1', machine_id: host, observed_at,
      resources: {
        cpu_cores: 10, memory_bytes: 16 * 1024 ** 3,
        cpu_pressure_percent: cpu, memory_pressure_percent: memory,
        disk_free_bytes: 40 * 1024 ** 3, disk_used_percent: 60,
      },
    }) };
  }

  beforeEach(async () => {
    fleet.getFleetStatus.mockRestore();
    vi.useFakeTimers();
    await seedExecutionDirectoryFixture({ machineIds: [host] });
    vi.stubGlobal('fetch', probe.mockReset().mockResolvedValue(report(100)));
    fleet.startFleetRefresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(fleet.getFleetStatus()[0]).toMatchObject({ id: host, online: true, pressure: 1 });
    _candidatePool = [codeTask];
  });

  afterEach(() => {
    fleet.stopFleetRefresh();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('worker 仍缓存完整健康报告时只复采压力，恢复后同轮派发', async () => {
    const { createFleetWorkerServer } = await import('../../scripts/fleet-worker/fleet-worker.cjs');
    const health = await report(100).json();
    const probeHealth = vi.fn(async () => ({
      ...health, orbstack: { version: '1' }, docker: { available: true },
      tailscale: { connected: true }, callback: { reachable: true }, worktree: { root_ready: true },
      container: { probe_succeeded: true }, runtime_resources: { postgres: { available: true } },
    }));
    const execFileFn = vi.fn(async (file, args) => {
      if (file === 'memory_pressure') return 'System-wide memory free percentage: 60%';
      if (args.includes('vm.loadavg')) return '{ 2.00 5.00 7.00 }';
      if (args.includes('hw.ncpu')) return '10';
      throw Error(file);
    });
    const worker = createFleetWorkerServer({ machineId: host, platform: 'darwin', probeHealth, execFileFn });
    probe.mockImplementation((url, { headers }) => new Promise(resolve => {
      worker.emit('request', { method: 'GET', url: new URL(url).pathname, headers }, {
        writeHead(status) { this.status = status; },
        end(body) { resolve(new Response(body, { status: this.status })); },
      });
    }));
    fleet.stopFleetRefresh();
    fleet.startFleetRefresh();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fleet.getFleetStatus()[0].pressure).toBe(1);
    expect((await dispatch()).dispatched).toBe(true);
    expect(probeHealth).toHaveBeenCalledTimes(1);
    expect(fleet.getFleetStatus()[0].pressure).toBe(1);
  });

  it('25 秒前负载满，目标已恢复时本轮即派发，后续复用', async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    probe.mockResolvedValue(report(20));
    expect((await dispatch()).dispatched).toBe(true);
    _candidatePool = [{ ...codeTask, id: 'next' }];
    expect((await dispatch()).dispatched).toBe(true);
    expect(mockScriptDispatch.mock.calls.map(([task]) => task.id)).toEqual(['code1', 'next']);
    expect(probe.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(probe.mock.calls[0][0]));
  });
});
