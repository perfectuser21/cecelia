// SPDX-License-Identifier: MIT
// 退役 Claude Code 后，保留历史池中禁用 account3 的回归。
//
// 历史：
//   H14（cp-0510075509）：account3 订阅退订 → claude CLI 403 → 移除 account3，列表 = [account1, account2]。
//   B51（cp-0601200454）：以"account1 缺凭据、account3 凭据恢复"为由改为 [account2, account3]。
//   B53（cp-0602131500）：account3 的 org 订阅禁用了 Claude Code（spawn 返 403 organization disabled），
//     实测 planner 被派 account3 秒退 exit 1、harness 卡死。org 禁用 ≠ 凭据失效，B51 前提错误。
//     account1 仍无凭据。→ 列表收敛为 [account2]，account1 + account3 均移除。
//   2026-06-11（cp-06110930）：account1 凭据已恢复（见 account-usage.js 行内注释 "account1 凭据已恢复
//     (Jun 2026)，与 account2 轮换"；当日运行日志 account-usage 在 account1/account2 间轮换）。
//     调度池 account-usage.js → [account1, account2]。本测试旧断言"仅 account2"对 account-usage.js 已 stale。
//   2026-07-02（PR #3506）：account1 加回凭据监控名单——credentials-health-scheduler.js 与
//     credential-expiry-checker.js 均 = [account1, account2]。该 PR 未同步本测试（vitest --changed
//     漏跑 fs 读取型测试，known issue），main 上断言 stale，随 #3511 对齐。
//
import { describe, test, expect, vi } from 'vitest';
import { runCredentialsHealthCheck } from '../../packages/brain/src/credentials-health-scheduler.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../../packages/brain/src/actions.js', () => ({ createTask: vi.fn() }));
vi.mock('../../packages/brain/src/alerting.js', () => ({ raise: vi.fn() }));
vi.mock('fs', () => ({ readFileSync: vi.fn(), existsSync: vi.fn() }));

const { readFileSync } = await vi.importActual('node:fs');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function loadSrc(rel) {
  return readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

describe('账号池守护 — account3 永不出现在任何池里（org 禁用）', () => {
  test('account-usage.js 调度池 = [account1, account2]（account1 凭据已恢复；禁 account3）', () => {
    const src = loadSrc('packages/brain/src/account-usage.js');
    const m = src.match(/const ACCOUNTS\s*=\s*\[([^\]]+)\]/);
    expect(m).toBeTruthy();
    expect(m[1]).toContain('account1');
    expect(m[1]).toContain('account2');
    expect(m[1]).not.toContain('account3');
  });

  test('现役巡检不探测任何 Claude 账号，历史行不能使其重新入池', async () => {
    const fs = await import('fs');
    const pool = { query: async sql => ({ rows: sql.includes('FROM ops_model_accounts') ? [
      { account_id: 'claude-account3', provider: 'claude', status: 'ok' },
    ] : [] }) };
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    try {
      const { results } = await runCredentialsHealthCheck(pool, new Date('2026-12-25T19:01:00Z'));
      expect(results).not.toHaveProperty('claude');
      expect(results.codex.map(row => row.account)).toEqual(['team1', 'team6']);
      expect(fs.existsSync).not.toHaveBeenCalled();
      expect(fs.readFileSync).not.toHaveBeenCalled();
      expect(fetch.mock.calls.map(args => args[0])).toEqual([expect.stringContaining('/notebook/auth-check')]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('credential-expiry-checker.js 不再维护 Claude 账号池', () => {
    const src = loadSrc('packages/brain/src/credential-expiry-checker.js');
    expect(src).not.toMatch(/const ACCOUNTS\s*=/);
    expect(src).not.toContain('account3');
  });
});
