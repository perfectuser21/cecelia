import { describe, expect, it, vi } from 'vitest';
vi.mock('../db.js', () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
import eventDb from '../db.js';
import { emit as legacyEmit, on } from '../event-bus.js';
import { dispatchAgentApiSkillDelivery, sweepAgentApiSkillDeliveries } from './agent-api-skill-delivery.js';

function memory(delivery) {
  const state = structuredClone(delivery);
  const pool = { query: vi.fn(async (sql, args) => {
    if (sql.startsWith('SELECT id FROM tasks')) return { rows: [{ id: 'one' }] };
    const [, kind, token, value] = args;
    const item = state[kind];
    if (sql.includes("'state','executing'")) {
      if (item?.state !== 'pending') return { rows: [] };
      if (kind === 'task' && state.run?.state !== 'delivered') return { rows: [] };
      Object.assign(item, { state: 'executing', token, started_at_epoch: 1 });
      return { rows: [{ delivery: structuredClone(item) }] };
    }
    if (sql.includes("to_jsonb('uncertain'::text)")) {
      if (item?.state === 'executing' && item.started_at_epoch === 1) item.state = 'uncertain';
    } else if (item?.state === 'executing' && item.token === token) item.state = value;
    return { rows: [] };
  }) };
  return { pool, state };
}

describe('Agent API Skill 终态交付', () => {
  it('扫描以有界并发处理同批任务，慢任务不阻挡其他任务', async () => {
    const fixtures = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [String(i), memory({
      run: { state: 'pending', event: { payload: { id: String(i) } } },
      task: { state: 'pending', status: 'completed' },
    })]));
    const pool = { query: vi.fn((sql, args) => sql.startsWith('SELECT id FROM tasks')
      ? Promise.resolve({ rows: Object.keys(fixtures).map(id => ({ id })) })
      : fixtures[args[0]].pool.query(sql, args)) };
    const releases = new Map();
    const started = [];
    const emit = vi.fn(async (_type, _source, { id }) => {
      started.push(id);
      await new Promise(resolve => releases.set(id, resolve));
      return { delivered: true };
    });
    const hook = vi.fn(async (_pool, id) => {
      expect(fixtures[id].state.run.state).toBe('delivered');
      return { delivered: true };
    });
    const sweep = sweepAgentApiSkillDeliveries(pool, { emit, afterTerminalTransition: hook });
    try {
      await vi.waitFor(() => expect(started.length).toBe(4), { timeout: 200 });
      releases.get('1')();
      await vi.waitFor(() => expect(started).toContain('4'), { timeout: 200 });
      expect(fixtures['0'].state.run.state).toBe('executing');
      expect(fixtures['1'].state.task.state).toBe('delivered');
    } finally {
      while (started.length < 6) {
        for (const release of releases.values()) release();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      for (const release of releases.values()) release();
      await sweep;
    }
    expect(hook).toHaveBeenCalledTimes(6);
  });
  it('单个任务数据库出错时继续处理其他任务并报告错误', async () => {
    const f = memory({ run: { state: 'pending', event: {} }, task: null });
    const failure = Error('database failure');
    const pool = { query: vi.fn((sql, args) => {
      if (sql.startsWith('SELECT id FROM tasks')) return Promise.resolve({ rows: [{ id: 'bad' }, { id: 'good' }] });
      if (args[0] === 'bad') return Promise.reject(failure);
      return f.pool.query(sql, args);
    }) };
    const emit = vi.fn(async () => ({ delivered: true }));
    await expect(sweepAgentApiSkillDeliveries(pool, { emit })).rejects.toBe(failure);
    expect(f.state.run.state).toBe('delivered');
    expect(emit).toHaveBeenCalledTimes(1);
  });
  it('先持久化 executing，明确确认后才记 delivered', async () => {
    const f = memory({ run: { state: 'pending', event: { eventType: 'run.finished', source: 'task-run', payload: {} } }, task: null });
    const emit = vi.fn(async () => { expect(f.state.run.state).toBe('executing'); return { delivered: true }; });
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit })).toEqual([]);
    expect(f.state.run.state).toBe('delivered');
    await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit });
    expect(emit).toHaveBeenCalledTimes(1);
  });
  it('抛错或没有明确回执时记 uncertain 且不重发', async () => {
    const f = memory({ run: { state: 'pending', event: {} }, task: { state: 'pending', status: 'completed' } });
    const emit = vi.fn(async () => { throw Error('unknown'); });
    const afterTerminalTransition = vi.fn(async () => ({ relayed: true }));
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, afterTerminalTransition }))
      .toEqual(['run_finished_emit_failed']);
    expect(f.state.run.state).toBe('uncertain'); expect(f.state.task.state).toBe('pending');
    await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, afterTerminalTransition });
    expect(emit).toHaveBeenCalledTimes(1); expect(afterTerminalTransition).not.toHaveBeenCalled();
  });
  it('生产默认事件和无需接棒的终态均可确认交付', async () => {
    eventDb.query.mockResolvedValueOnce({ rows: [] });
    const f = memory({ run: { state: 'pending', event: { eventType: 'run.finished', source: 'test', payload: {} } }, task: { state: 'pending', status: 'failed' } });
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one')).toEqual([]);
    expect(f.state.run.state).toBe('delivered');
    expect(f.state.task.state).toBe('delivered');
  });
  it('生产事件订阅者失败后状态未知并阻止接棒', async () => {
    eventDb.query.mockResolvedValueOnce({ rows: [] });
    const off = on('run.finished', async () => { throw Error('subscriber failed'); });
    try {
      const f = memory({ run: { state: 'pending', event: { eventType: 'run.finished', source: 'test', payload: {} } }, task: { state: 'pending', status: 'completed' } });
      expect(await dispatchAgentApiSkillDelivery(f.pool, 'one')).toEqual(['run_finished_emit_failed']);
      expect(f.state.run.state).toBe('uncertain');
      expect(f.state.task.state).toBe('pending');
    } finally { off(); }
  });
  it('生产事件写入失败后状态未知且不能接棒', async () => {
    eventDb.query.mockRejectedValueOnce(Error('database failure'));
    const f = memory({ run: { state: 'pending', event: { eventType: 'run.finished', source: 'test', payload: {} } }, task: { state: 'pending', status: 'failed' } });
    await dispatchAgentApiSkillDelivery(f.pool, 'one');
    expect(f.state.run.state).toBe('uncertain');
    expect(f.state.task.state).toBe('pending');
  });
  it('生产默认 completed 接棒仅有备注时确认交付', async () => {
    const f = memory({ run: { state: 'delivered' }, task: { state: 'pending', status: 'completed' } });
    const query = f.pool.query;
    f.pool.query = vi.fn(async (sql, args) => sql.startsWith('SELECT id, title, status')
      ? { rows: [{ id: 'one', status: 'completed', task_type: 'data', result: { handoff: { schema_version: 1, next_steps: [{ kind: 'note', title: '记录' }] } } }] }
      : query(sql, args));
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one')).toEqual([]);
    expect(f.state.task.state).toBe('delivered');
  });
  it('默认接棒中子步骤失败时不能声称交付成功', async () => {
    const f = memory({ run: { state: 'delivered' }, task: { state: 'pending', status: 'completed' } });
    const query = f.pool.query;
    f.pool.query = vi.fn(async (sql, args) => {
      if (sql.startsWith('SELECT id, title, status')) return { rows: [{ id: 'one', status: 'completed', task_type: 'data', result: { handoff: { schema_version: 1, next_steps: [{ kind: 'decision', title: 'next' }] } } }] };
      if (sql.includes('SELECT id FROM decisions')) throw Error('decision failed');
      return query(sql, args);
    });
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one')).toEqual(['terminal_hook_failed']);
    expect(f.state.task.state).toBe('uncertain');
  });
  it('原事件总线仍吞掉写入和订阅者异常', async () => {
    eventDb.query.mockRejectedValueOnce(Error('old write failure'));
    const off = on('legacy-test', async () => { throw Error('old subscriber failure'); });
    try { await expect(legacyEmit('legacy-test', 'test', {})).resolves.toBeUndefined(); }
    finally { off(); }
  });
  it('默认接棒读取失败时保留未知状态', async () => {
    const f = memory({ run: { state: 'delivered' }, task: { state: 'pending', status: 'completed' } });
    const query = f.pool.query;
    f.pool.query = vi.fn(async (sql, args) => {
      if (sql.startsWith('SELECT id, title, status')) throw Error('relay lookup failed');
      return query(sql, args);
    });
    expect(await dispatchAgentApiSkillDelivery(f.pool, 'one')).toEqual(['terminal_hook_failed']);
    expect(f.state.task.state).toBe('uncertain');
    await dispatchAgentApiSkillDelivery(f.pool, 'one');
    expect(f.state.task.state).toBe('uncertain');
  });
  it('并发调用按运行事件完成后才执行任务接棒', async () => {
    const f = memory({ run: { state: 'pending', event: {} }, task: { state: 'pending', status: 'completed' } });
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const emit = vi.fn(async () => { entered(); await new Promise(resolve => { release = resolve; }); return { delivered: true }; });
    const hook = vi.fn(async () => { expect(f.state.run.state).toBe('delivered'); return { delivered: true }; });
    const first = dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, afterTerminalTransition: hook });
    await started;
    await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, afterTerminalTransition: hook });
    expect(hook).not.toHaveBeenCalled();
    release(); await first;
    expect(emit).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(1);
  });
  it('事件超时后即使迟到成功也不能接棒或重发', async () => {
    vi.useFakeTimers();
    try {
      const f = memory({ run: { state: 'pending', event: {} }, task: { state: 'pending', status: 'completed' } });
      let release;
      const emit = vi.fn(() => new Promise(resolve => { release = resolve; }));
      const hook = vi.fn(async () => ({ delivered: true }));
      const first = dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, afterTerminalTransition: hook, timeoutSeconds: 1 });
      await vi.advanceTimersByTimeAsync(1000); await first;
      release({ delivered: true }); await Promise.resolve();
      await sweepAgentApiSkillDeliveries(f.pool, { emit, afterTerminalTransition: hook });
      expect(f.state.run.state).toBe('uncertain');
      expect(f.state.task.state).toBe('pending');
      expect(emit).toHaveBeenCalledTimes(1); expect(hook).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('调用悬挂时到期标记 uncertain，后续不再调用', async () => {
    vi.useFakeTimers();
    try {
      const f = memory({ run: { state: 'pending', event: {} }, task: null });
      const emit = vi.fn(() => new Promise(() => {}));
      const delivery = dispatchAgentApiSkillDelivery(f.pool, 'one', { emit, timeoutSeconds: 1 });
      await vi.advanceTimersByTimeAsync(1000);
      await delivery;
      expect(f.state.run.state).toBe('uncertain');
      await dispatchAgentApiSkillDelivery(f.pool, 'one', { emit });
      expect(emit).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('超时执行转 uncertain，扫描数量有上限', async () => {
    const f = memory({ run: { state: 'executing', token: 'old', started_at_epoch: 1 }, task: null });
    const emit = vi.fn();
    await sweepAgentApiSkillDeliveries(f.pool, { limit: 1000, emit });
    expect(f.pool.query.mock.calls[0][1]).toEqual([100, 300]);
    expect(f.state.run.state).toBe('uncertain'); expect(emit).not.toHaveBeenCalled();
  });
});
