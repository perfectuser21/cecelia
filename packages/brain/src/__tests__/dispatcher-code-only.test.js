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
import * as fleet from '../fleet-resource-cache.js';
import { workerBridgeUrlFor } from '../machine-registry.js';
import { seedExecutionDirectoryFixture } from './helpers/execution-directory-fixture.js';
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
const scan = { ...codeTask, id: 'scan', title: '业务扫描', payload: { host: 'us-mac-m4', cmd: 'true', timeout_sec: 30 } };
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
  vi.spyOn(fleet, 'getScriptHostStatus').mockImplementation(host => _fleet.find(machine => machine.id === host));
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

it('普通脚本因执行机离线排队时，同轮继续为其他机器派发', async () => {
  _budget.dispatchAllowed = true;
  _fleet = [{ id: 'us-mac-m4', online: false }, { id: 'xian-mac-m4', online: true, pressure: 0.1 }];
  _candidatePool = Array.from({ length: 7 }, (_, index) => ({ ...scan, id: `wait-${index}` }));
  _candidatePool.push({ ...scan, id: 'ready', payload: { ...scan.payload, host: 'xian-mac-m4' } });
  expect((await dispatchNextTask(null, { excludeCode: true })).dispatched).toBe(true);
  expect(mockScriptDispatch.mock.calls.map(([task]) => task.id)).toEqual(['ready']);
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
    fleet.getScriptHostStatus.mockRestore();
    vi.useFakeTimers();
    await seedExecutionDirectoryFixture({ machineIds: [] });
    fleet.startFleetRefresh();
    fleet.stopFleetRefresh();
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

  it('新鲜高压直接等待，附上负载分项', async () => {
    expect((await dispatch()).dispatched).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(mockTaskEvent.mock.calls[0][3]).toMatchObject({
      host, pressure: 1, cpu_pressure_percent: 100, memory_pressure_percent: 40,
      pressure_sources: ['load'], reason: 'host_pressure',
      observed_at: fleet.getFleetStatus()[0].observed_at, checked_at: expect.any(String),
    });
  });

  it('普通脚本在目标机高压时留队，压力恢复后下一轮派发原单', async () => {
    _budget.dispatchAllowed = true;
    _candidatePool = [scan];
    const next = () => dispatchNextTask(null, { excludeCode: true });
    expect((await next()).dispatched).toBe(false);
    expect(mockTaskEvent).toHaveBeenCalledWith(expect.anything(), scan.id, 'script_host_resource_wait',
      expect.objectContaining({ host, reason: 'host_pressure', pressure_sources: ['load'] }));
    expect(mockUpdateTask).not.toHaveBeenCalled();
    expect(mockScriptDispatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    probe.mockResolvedValue(report(15));
    expect((await next()).dispatched).toBe(true);
    expect(mockScriptDispatch.mock.calls.map(([task]) => task.id)).toEqual([scan.id]);
  });

  it('并发候选只复核一次，内存到达阈值仍拒派', async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    _candidatePool.push({ ...codeTask, id: 'other' });
    probe.mockResolvedValue(report(10, 90));
    await Promise.all([dispatch(), dispatch()]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(mockScriptDispatch).not.toHaveBeenCalled();
    expect(mockTaskEvent.mock.calls.map(([, id]) => id).sort()).toEqual(['code1', 'code1', 'other', 'other']);
    expect(mockTaskEvent.mock.calls[0][3]).toMatchObject({
      pressure: 0.9, pressure_sources: ['memory'], cpu_pressure_percent: 10, memory_pressure_percent: 90,
    });
  });

  it.each([0, -1])('旧低压不能解锁，采样时间偏移 %i 毫秒', async offset => {
    const observed = Date.parse(fleet.getFleetStatus()[0].observed_at);
    await vi.advanceTimersByTimeAsync(25_000);
    probe.mockResolvedValue(report(10, 40, new Date(observed + offset).toISOString()));
    expect((await dispatch()).dispatched).toBe(false);
    expect(mockScriptDispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['离线', () => ({ ok: false, status: 503 }), 'worker_health_unavailable'],
    ['异机', health => ({ ...health, machine_id: 'xian-mac-m1' }), 'worker_health_machine_mismatch'],
    ['同时间低压分项', health => ({ ...health, script_pressure: {
      observed_at: health.observed_at, cpu_pressure_percent: 0, memory_pressure_percent: 0,
    } }), 'worker_health_stale'],
    ['分项不全', health => ({ ...health, script_pressure: { observed_at: health.observed_at } }), 'worker_health_resources_invalid'],
  ])('%s时拒派且不把故障标为满载', async (_, mutate, reason) => {
    await vi.advanceTimersByTimeAsync(25_000);
    const result = mutate(await report(100).json());
    probe.mockResolvedValue(result.ok === false ? result : { ok: true, json: async () => result });
    expect((await dispatch()).dispatched).toBe(false);
    expect(mockTaskEvent.mock.calls[0][3]).toMatchObject({
      reason, pressure: null, pressure_sources: [], cpu_pressure_percent: null, memory_pressure_percent: null,
    });
    expect(mockScriptDispatch).not.toHaveBeenCalled();
  });

  it('超时后继续筛选，迟到的低压响应不能放行', async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    let finish;
    probe.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    _candidatePool.push({ ...codeTask, id: 'other' });
    const run = dispatch();
    await vi.advanceTimersByTimeAsync(499);
    expect(mockTaskEvent.mock.calls.map(([, id, , event]) => [id, event.reason])).toEqual([
      ['code1', 'worker_health_timeout'], ['other', 'worker_health_timeout'],
    ]);
    expect((await run).dispatched).toBe(false);
    finish(report(20));
    expect((await dispatch()).dispatched).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(mockScriptDispatch).not.toHaveBeenCalled();
  });

  it('慢主机共用时间预算，健康主机按自己的任务派发', async () => {
    const other = 'xian-mac-m1';
    const ready = 'xian-mac-m4';
    fleet.stopFleetRefresh();
    const hosts = [host, other, ready];
    await seedExecutionDirectoryFixture({ machineIds: hosts });
    probe.mockImplementation(async url => {
      const machine_id = hosts.find(id => url === workerBridgeUrlFor(id) + '/health');
      const health = await report(machine_id === ready ? 15 : 100).json();
      return { ok: true, json: async () => ({ ...health, machine_id }) };
    });
    fleet.startFleetRefresh();
    await vi.advanceTimersByTimeAsync(25_000);
    probe.mockClear().mockImplementation(() => new Promise(() => {}));
    for (const id of [other, ready]) {
      _candidatePool.push({ ...codeTask, id, payload: { ...codeTask.payload, host: id } });
    }
    const run = dispatch();
    await vi.advanceTimersByTimeAsync(499);
    expect(mockScriptDispatch.mock.calls.map(([task]) => task.id)).toEqual([ready]);
    expect((await run).dispatched).toBe(true);
    expect(probe.mock.calls.map(([url]) => url)).toEqual([workerBridgeUrlFor(host) + '/health']);
  });

  it.each([
    [25_000, true], [0, false], [-1_000, false],
  ])('复用在途周期采样，低压报告相差 %i 毫秒，本轮和下次派发均为 %s', async (offset, allowed) => {
    const previous = Date.parse(fleet.getFleetStatus()[0].observed_at);
    await vi.advanceTimersByTimeAsync(25_000);
    let finish;
    probe.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fleet.stopFleetRefresh();
    fleet.startFleetRefresh();
    const run = dispatch();
    await vi.advanceTimersByTimeAsync(1);
    finish(report(20, 40, new Date(previous + offset).toISOString()));
    const first = await run;
    _candidatePool = [{ ...codeTask, id: 'next' }];
    const next = await dispatch();
    expect([first.dispatched, next.dispatched]).toEqual([allowed, allowed]);
    expect(mockScriptDispatch).toHaveBeenCalledTimes(allowed ? 2 : 0);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('周期低压早于脚本最近一次内存高压，仍拒派直到更新的低压到达', async () => {
    const initial = Date.parse(fleet.getFleetStatus()[0].observed_at);
    await vi.advanceTimersByTimeAsync(25_000);
    probe.mockResolvedValue(report(20, 98));
    expect((await dispatch()).dispatched).toBe(false);
    const high = mockTaskEvent.mock.calls[0][3];
    async function refreshAt(time) {
      fleet.stopFleetRefresh();
      probe.mockResolvedValue(report(20, 40, new Date(time).toISOString()));
      fleet.startFleetRefresh();
      await vi.advanceTimersByTimeAsync(1);
    }
    await refreshAt(initial + 15_000);
    expect((await dispatch()).dispatched).toBe(false);
    expect(mockTaskEvent.mock.calls[1][3]).toMatchObject({
      observed_at: high.observed_at, pressure_sources: ['memory'], pressure: 0.98,
    });
    expect(mockScriptDispatch).not.toHaveBeenCalled();
    await refreshAt(Date.now());
    expect((await dispatch()).dispatched).toBe(true);
  });

  it('复核途中周期刷新判离线，先前在途低压不能覆盖', async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    let finish;
    probe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const run = dispatch();
    await vi.advanceTimersByTimeAsync(1);
    fleet.stopFleetRefresh();
    probe.mockRejectedValue(new Error('offline'));
    fleet.startFleetRefresh();
    await vi.advanceTimersByTimeAsync(1);
    finish(report(20));
    expect((await run).dispatched).toBe(false);
    expect(fleet.getFleetStatus()[0].online).toBe(false);
    expect(mockScriptDispatch).not.toHaveBeenCalled();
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
