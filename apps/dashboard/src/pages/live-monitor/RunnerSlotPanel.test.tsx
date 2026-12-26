import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import LiveMonitorPage from './LiveMonitorPage';

const snapshot = {
  ok: true, total: 2,
  zones: {
    user: { budget: 1, used: 1, slots: [
      { slot: 1, zone: 'user', active: true, occupied: true, task_title: '用户会话' },
    ] },
    cecelia: { budget: 1, used: 1, slots: [
      { slot: 1, zone: 'cecelia', active: true, occupied: true, task_title: '拆解目标' },
    ] },
    taskPool: { budget: 2, used: 2, slots: [
      { slot: 1, zone: 'taskPool', active: false, occupied: true, task_title: '未证实任务' },
      { slot: 2, zone: 'taskPool', active: true, occupied: true, task_title: '实跑任务' },
    ] },
  },
};

async function renderMonitor(readStatus: () => Response) {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async (url: string) =>
    url === '/api/brain/runner-status' ? readStatus() : Response.json({}));
  await act(async () => { render(<MemoryRouter><LiveMonitorPage /></MemoryRouter>); });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('实时监控槽位', () => {
  it('按有效容量报告过载，三个区只为已证实运行者亮灯', async () => {
    await renderMonitor(() => Response.json(snapshot));
    for (const title of ['用户会话', '拆解目标', '实跑任务']) {
      expect(screen.getByText(title)).toBeVisible();
    }
    expect(screen.getByText('占用 4 / 有效容量 2')).toBeVisible();
    expect(screen.getByText('超载 2')).toBeVisible();
    expect(screen.getAllByLabelText('运行中')).toHaveLength(3);
    expect(screen.getByText('占用待核实')).toBeVisible();
  });

  it('零进程时区分空闲和占用待核实', async () => {
    await renderMonitor(() => Response.json({
      ok: true, total: 2,
      zones: {
        user: { budget: 0, used: 0, slots: [] },
        cecelia: { budget: 0, used: 0, slots: [] },
        taskPool: { budget: 2, used: 1, slots: [
          snapshot.zones.taskPool.slots[0],
          { slot: 2, zone: 'taskPool', active: false, occupied: false },
        ] },
      },
    }));
    expect(screen.getByText('占用 1 / 有效容量 2')).toBeVisible();
    expect(screen.getByText('占用待核实')).toBeVisible();
    expect(screen.queryByLabelText('运行中')).toBeNull();
    expect(screen.queryByText(/超载/)).toBeNull();
  });

  it('采样失败后撤下旧灯，恢复后重显当前任务', async () => {
    let failed = false;
    await renderMonitor(() => failed ? new Response(null, { status: 503 }) : Response.json(snapshot));
    expect(screen.getByText('实跑任务')).toBeVisible();
    failed = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.queryByText('实跑任务')).toBeNull();
    expect(screen.getByText('槽位状态不可用')).toBeVisible();
    failed = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByText('实跑任务')).toBeVisible();
  });
});
