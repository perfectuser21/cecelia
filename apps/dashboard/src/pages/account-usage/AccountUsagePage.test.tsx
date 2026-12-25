/**
 * AccountUsagePage — 账号用量页集成测试
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { act } from 'react';

vi.mock('react-router-dom', () => ({
  MemoryRouter: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
  useNavigate: () => vi.fn(),
}));

import AccountUsagePage from './AccountUsagePage';

const mockCodexUsage = {
  ok: true,
  usage: {
    team1: { primaryUsedPct: 8, secondaryUsedPct: 6, verdict: 'unknown', tokenExpired: false },
    team6: { primaryUsedPct: null, secondaryUsedPct: 37, verdict: 'usable', tokenExpired: false },
  },
};

beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => mockCodexUsage });
});

describe('AccountUsagePage', () => {
  it('仅展示接口提供的现役账号，未知和缺失的窗口不显示为零', async () => {
    await act(async () => { render(<AccountUsagePage />); });
    expect(screen.getByText('账号用量')).toBeInTheDocument();
    expect(screen.getByText('← 返回')).toBeInTheDocument();
    expect(screen.getByText('OpenAI Codex')).toBeInTheDocument();
    expect(screen.queryByText('Claude Code')).not.toBeInTheDocument();
    expect(screen.getAllByText(/^CDX-/).map(node => node.textContent)).toEqual(['CDX-1', 'CDX-6']);
    expect(screen.getByText('37%')).toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.queryByText('8%')).not.toBeInTheDocument();
    expect(screen.getByText('用量未知')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('保留过期标记', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      ok: true, usage: { team1: { verdict: 'unusable', tokenExpired: true } },
    }));
    await act(async () => { render(<AccountUsagePage />); });
    expect(screen.getByText('EXPIRED')).toBeInTheDocument();
  });

  it('请求失败显示错误信息', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('network error'));
    await act(async () => { render(<AccountUsagePage />); });
    expect(screen.getByText(/network error/)).toBeInTheDocument();
  });

  it('强制刷新只请求 Codex，并立即显示新读数', async () => {
    await act(async () => { render(<AccountUsagePage />); });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      ok: true, usage: { team6: { verdict: 'usable', secondaryUsedPct: 0, primaryUsedPct: null } },
    }));
    await act(async () => { fireEvent.click(screen.getByText('强制刷新')); });
    expect(vi.mocked(fetch).mock.calls).toEqual([
      ['/api/brain/codex-usage'], ['/api/brain/codex-usage/refresh', { method: 'POST' }],
    ]);
    expect(screen.getByText('0%')).toBeInTheDocument();
  });
});
