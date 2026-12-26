import { beforeEach, describe, expect, it, vi } from 'vitest';

const runTickSafe = vi.hoisted(() => vi.fn());
const waitForTickIdle = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../tick-loop.js', () => ({ runTickSafe, waitForTickIdle }));

describe('dispatch wake', () => {
  beforeEach(async () => {
    runTickSafe.mockReset();
    waitForTickIdle.mockReset().mockResolvedValue(undefined);
    vi.resetModules();
  });

  it('新任务唤醒异步返回，同一 burst 只执行一次 tick', async () => {
    runTickSafe.mockResolvedValue({ actions_taken: [] });
    const { requestDispatchWake } = await import('../dispatch-wake.js');

    expect(requestDispatchWake('task-created')).toBeUndefined();
    requestDispatchWake('task-created');
    requestDispatchWake('task-created');
    expect(runTickSafe).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(1));
    expect(runTickSafe).toHaveBeenCalledWith('dispatch-wake');
  });

  it('tick 执行中收到重复请求只追加一次后续执行', async () => {
    let finishFirst;
    runTickSafe
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValue({ actions_taken: [] });
    const { requestDispatchWake } = await import('../dispatch-wake.js');

    requestDispatchWake('slot-released');
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(1));
    requestDispatchWake('task-created');
    requestDispatchWake('slot-released');
    expect(runTickSafe).toHaveBeenCalledTimes(1);

    finishFirst({ actions_taken: [] });
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(2));
  });

  it('派发失败不泄漏锁，后续请求仍可执行', async () => {
    runTickSafe.mockRejectedValueOnce(new Error('dispatch unavailable'))
      .mockResolvedValueOnce({ actions_taken: [] });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { requestDispatchWake } = await import('../dispatch-wake.js');

    requestDispatchWake('slot-released');
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(1));
    requestDispatchWake('task-created');
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(2));

    error.mockRestore();
  });

  it('普通 tick 占锁时等待其完成，再可靠补跑一次', async () => {
    let releaseTick;
    waitForTickIdle.mockImplementationOnce(() => new Promise(resolve => { releaseTick = resolve; }));
    runTickSafe.mockResolvedValueOnce({ skipped: true, reason: 'already_running' })
      .mockResolvedValueOnce({ actions_taken: ['dispatched'] });
    const { requestDispatchWake } = await import('../dispatch-wake.js');

    requestDispatchWake('task-created');
    await vi.waitFor(() => expect(waitForTickIdle).toHaveBeenCalledOnce());
    expect(runTickSafe).toHaveBeenCalledTimes(1);

    releaseTick();
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(2));
  });

  it('模块重载后不保留进程内待处理状态，常规 tick 入口仍独立工作', async () => {
    runTickSafe.mockResolvedValue({ actions_taken: [] });
    const first = await import('../dispatch-wake.js');
    first.requestDispatchWake('task-created');
    await vi.waitFor(() => expect(runTickSafe).toHaveBeenCalledTimes(1));

    vi.resetModules();
    await import('../dispatch-wake.js');
    await Promise.resolve();
    expect(runTickSafe).toHaveBeenCalledTimes(1);

    await runTickSafe('loop');
    expect(runTickSafe).toHaveBeenLastCalledWith('loop');
  });
});
