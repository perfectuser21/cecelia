import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTickSafe, startTickLoop, stopTickLoop, TICK_TIMEOUT_MS } from '../tick-loop.js';
import { resetTickStateForTests } from '../tick-state.js';
import { dispatchNextTask } from '../dispatcher.js';
import { isAllowed } from '../circuit-breaker.js';
import { canDispatch } from '../alertness/index.js';
import { isDraining } from '../drain.js';
import pool from '../db.js';

vi.mock('../dispatcher.js', () => ({ dispatchNextTask: vi.fn() }));
vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));
vi.mock('../guidance.js', () => ({ getGuidance: async () => null }));
vi.mock('../circuit-breaker.js', () => ({ isAllowed: vi.fn() }));
vi.mock('../alertness/index.js', () => ({ canDispatch: vi.fn() }));
vi.mock('../drain.js', () => ({ isDraining: vi.fn() }));
vi.mock('../tick-stats.js', () => ({ recordTickExecution: async () => {} }));
vi.mock('../recovery-loop.js', () => ({ startRecoveryLoop: vi.fn(), stopRecoveryLoop: vi.fn() }));
vi.mock('../events/taskEvents.js', () => ({ publishCognitiveState: vi.fn() }));
vi.mock('../capability-probe.js', () => ({ startProbeLoop: vi.fn() }));

const accepted = task_id => ({ dispatched: true, task_id, actions: [] });
const empty = { dispatched: false, reason: 'no_dispatchable_task', actions: [] };
let tickEnabled;
let activeGoals;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  resetTickStateForTests();
  isAllowed.mockReturnValue(true);
  canDispatch.mockReturnValue(true);
  isDraining.mockReturnValue(false);
  vi.stubEnv('CECELIA_TICK_HARD_OFF', '0');
  tickEnabled = true;
  activeGoals = [{ id: 'kr' }];
  pool.query.mockImplementation(async (sql, params) => {
    if (params?.[0] === 'tick_enabled') return { rows: [{ value_json: { enabled: tickEnabled } }] };
    if (sql.includes('key_results')) return { rows: activeGoals };
    throw Error('未知查询 ' + sql);
  });
  dispatchNextTask.mockResolvedValue(empty);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetTickStateForTests();
  vi.useRealTimers();
});

describe('自动 Tick 连续准入', () => {
  it.each([1, 5, 10, 20])('单轮负载 %i', async demand => {
    const pending = Array.from({ length: demand }, (_, i) => 'task-' + i);
    const started = [];
    dispatchNextTask.mockImplementation(async (goals, options) => {
      if (options?.codeOnly || goals?.[0] !== 'kr' || !pending.length) return empty;
      const id = pending.shift();
      started.push(id);
      return accepted(id);
    });

    const result = await runTickSafe('loop');
    expect(new Set(started).size).toBe(demand);
    expect(result).toMatchObject({ dispatched: true, task_id: 'task-0' });
    expect(await runTickSafe('loop')).toMatchObject({ skipped: true, reason: 'throttled' });
  });

  it('积压超过单轮预算时只接受 20 单', async () => {
    let count = 0;
    dispatchNextTask.mockImplementation(async () => count < 30 ? accepted('task-' + ++count) : empty);
    expect(await runTickSafe('loop')).toMatchObject({ dispatched_count: 20 });
    expect(count).toBe(20);
  });

  it.each(['kr', 'native'])('脚本通道持续有货时仍轮到 %s，队列回读滞后也不重复', async lane => {
    if (lane === 'native') activeGoals = [];
    const started = [];
    dispatchNextTask.mockImplementation(async (goals, options = {}) => {
      const queue = options.codeOnly ? 'code' : options.nativeOnly && !goals ? 'native'
        : goals?.[0] === 'kr' && options.excludeCode ? 'kr' : 'unexpected';
      const id = [queue + '-1', queue + '-2'].find(id => !options.excludeTaskIds?.includes(id));
      if (!id || started.length >= 6) return empty;
      started.push(id);
      return accepted(id);
    });
    await runTickSafe('loop');
    expect(started).toEqual(['code-1', lane + '-1', 'code-2', lane + '-2']);
  });

  it('某通道容量耗尽后只继续另一通道，直到重新准入也被拒绝', async () => {
    const lanes = [];
    dispatchNextTask.mockImplementation(async (_, options) => {
      lanes.push(options?.codeOnly ? 'code' : 'kr');
      if (options?.codeOnly || lanes.length > 3) return { dispatched: false, reason: 'wait:capacity' };
      return accepted('task-' + lanes.length);
    });
    await runTickSafe('loop');
    expect(lanes).toEqual(['code', 'kr', 'kr', 'kr']);
  });

  it('无进展仅探测各通道一次', async () => {
    expect(await runTickSafe('loop')).toMatchObject({ dispatched: false });
    expect(dispatchNextTask).toHaveBeenCalledTimes(2);
  });

  it('在途结果未知时保留已成功的回执，停止整个批次', async () => {
    dispatchNextTask.mockResolvedValueOnce(accepted('first'))
      .mockResolvedValueOnce({ dispatched: false, execution_unknown: true });
    expect(await runTickSafe('loop')).toMatchObject({
      task_id: 'first', dispatched_count: 1, batch_stop: { execution_unknown: true },
    });
    expect(dispatchNextTask).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['熔断', () => isAllowed.mockReturnValue(false)],
    ['警觉度禁止', () => canDispatch.mockReturnValue(false)],
    ['排空', () => isDraining.mockReturnValue(true)],
    ['关闭持久开关', () => { tickEnabled = false; }],
    ['强制停止', () => vi.stubEnv('CECELIA_TICK_HARD_OFF', '1')],
  ])('首单后%s不再发起准入', async (_, stop) => {
    dispatchNextTask.mockImplementationOnce(async () => {
      stop();
      return accepted('first');
    });
    expect(await runTickSafe('loop')).toMatchObject({ dispatched: true, task_id: 'first' });
    expect(dispatchNextTask).toHaveBeenCalledTimes(1);
  });

  it('查询 KR 时超过截止时间，即使定时器尚未触发也不再派发', async () => {
    const query = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, params) => {
      if (sql.includes('key_results')) vi.setSystemTime(Date.now() + TICK_TIMEOUT_MS);
      return query(sql, params);
    });
    await runTickSafe('loop');
    expect(dispatchNextTask).toHaveBeenCalledTimes(1);
  });

  it('在途首单结束前停止循环，不能再启动下一单', async () => {
    startTickLoop();
    dispatchNextTask.mockImplementationOnce(async () => {
      stopTickLoop();
      return accepted('first');
    });
    await runTickSafe('loop');
    expect(dispatchNextTask).toHaveBeenCalledTimes(1);
  });

  it('并发触发只有一个执行者，超时旧轮返回不能续派或释放新锁', async () => {
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    dispatchNextTask.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const first = runTickSafe('loop');
    await vi.advanceTimersByTimeAsync(0);
    expect(await runTickSafe('loop')).toMatchObject({ reason: 'already_running' });
    expect(dispatchNextTask).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TICK_TIMEOUT_MS + 1);
    const next = runTickSafe('loop');
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatchNextTask).toHaveBeenCalledTimes(2);
    old.resolve(accepted('old'));
    await first;
    expect(dispatchNextTask).toHaveBeenCalledTimes(2);
    expect(await runTickSafe('manual')).toMatchObject({ reason: 'already_running' });
    current.resolve(accepted('current'));
    expect(await next).toMatchObject({ task_id: 'current' });
  });

  it.each(['manual', 'execution-callback'])('%s 保持首单成功即返回', async source => {
    dispatchNextTask.mockResolvedValue(accepted('first'));
    expect(await runTickSafe(source)).toMatchObject({ task_id: 'first' });
    expect(dispatchNextTask).toHaveBeenCalledTimes(1);
  });
});
