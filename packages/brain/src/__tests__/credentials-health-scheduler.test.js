/**
 * credentials-health.test.js
 *
 * 凭据健康巡检调度器单元测试（Gate 5 DoD）
 * 覆盖：
 *   - isInCredentialsHealthWindow 时间窗口判断
 *   - Codex 账本巡检和退役账号隔离
 *   - runCredentialsHealthCheck 主流程：窗口外跳过 / 去重 / 告警 + 任务创建
 *   - 故意使凭据失效 → 飞书告警 + Brain task 被创建
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock 依赖 ─────────────────────────────────────────────────────────────────

vi.mock('fs', async original => ({
  ...await original(),
  readFileSync: vi.fn(() => { throw new Error('禁止读取凭据'); }),
  existsSync: vi.fn(),
}));

vi.mock('../alerting.js', () => ({
  raise: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../actions.js', () => ({
  createTask: vi.fn().mockResolvedValue({ id: 'mock-task-id' }),
}));

// fetch mock（全局）
global.fetch = vi.fn();

import { readFileSync, existsSync } from 'fs';
import { raise } from '../alerting.js';
import { createTask } from '../actions.js';
import {
  isInCredentialsHealthWindow,
  checkNotebookLmAuth,
  checkCodexAuth,
  hasTodayCredentialsCheck,
  runCredentialsHealthCheck,
  _resetAlertDedup,
  TRIGGER_HOUR_UTC,
  TRIGGER_WINDOW_MINUTES,
} from '../credentials-health-scheduler.js';

// ── 测试工具 ──────────────────────────────────────────────────────────────────

function makePool({ hasToday = false, insertOk = true, accounts = [] } = {}) {
  return {
    query: vi.fn().mockImplementation(async (sql) => {
      if (sql.includes('SELECT id FROM cecelia_events') && sql.includes('credentials_health_completed')) {
        return { rows: hasToday ? [{ id: 'existing' }] : [] };
      }
      if (sql.includes('FROM ops_model_accounts')) return { rows: accounts };
      if (sql.includes('INSERT INTO cecelia_events')) {
        if (!insertOk) throw new Error('DB insert failed');
        return { rows: [] };
      }
      return { rows: [] };
    }),
  };
}

function utcDate(hour, minute = 0) {
  const d = new Date(0);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}

// ── 测试套件 ──────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  _resetAlertDedup();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('isInCredentialsHealthWindow', () => {
  it('在 UTC 19:00 时触发', () => {
    expect(isInCredentialsHealthWindow(utcDate(TRIGGER_HOUR_UTC, 0))).toBe(true);
    expect(isInCredentialsHealthWindow(utcDate(TRIGGER_HOUR_UTC, 4))).toBe(true);
  });

  it('在窗口外（UTC 19:05+）不触发', () => {
    expect(isInCredentialsHealthWindow(utcDate(TRIGGER_HOUR_UTC, TRIGGER_WINDOW_MINUTES))).toBe(false);
    expect(isInCredentialsHealthWindow(utcDate(TRIGGER_HOUR_UTC, 30))).toBe(false);
  });

  it('其他小时不触发', () => {
    expect(isInCredentialsHealthWindow(utcDate(0, 0))).toBe(false);
    expect(isInCredentialsHealthWindow(utcDate(12, 0))).toBe(false);
    expect(isInCredentialsHealthWindow(utcDate(18, 59))).toBe(false);
    expect(isInCredentialsHealthWindow(utcDate(20, 0))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('checkNotebookLmAuth', () => {
  it('bridge 返回 ok=true → auth 通过', async () => {
    global.fetch.mockResolvedValue({
      json: () => Promise.resolve({ ok: true, elapsed_ms: 100 }),
    });

    const result = await checkNotebookLmAuth();
    expect(result.ok).toBe(true);
  });

  it('bridge 返回 ok=false → auth 失败（凭据过期）', async () => {
    global.fetch.mockResolvedValue({
      json: () => Promise.resolve({ ok: false, error: 'auth failed: 401' }),
    });

    const result = await checkNotebookLmAuth();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('401');
  });

  it('fetch 抛出异常 → 返回 ok=false + error', async () => {
    global.fetch.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await checkNotebookLmAuth();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('ECONNREFUSED');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('checkCodexAuth', () => {
  it('只读现役账号账本，不把缺失读数当作健康', async () => {
    const pool = makePool({ accounts: [
      { account_id: 'codex-team1', provider: 'codex', last_checked_at: new Date(), status: 'ok', seven_day_pct: 100 },
      { account_id: 'codex-team3', provider: 'codex', status: 'key_expired' },
    ] });
    expect(await checkCodexAuth(pool)).toEqual([
      { account: 'team1', status: 'ok' },
      { account: 'team6', status: 'unknown' },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('runCredentialsHealthCheck', () => {

  it('非触发时间 → skipped_window=true，不告警', async () => {
    const pool = makePool();
    const now = utcDate(10, 0); // UTC 10:00，非触发时间

    const result = await runCredentialsHealthCheck(pool, now);

    expect(result.skipped_window).toBe(true);
    expect(raise).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
  });

  it('今日已运行 → skipped_today=true，不告警', async () => {
    const pool = makePool({ hasToday: true });
    const now = utcDate(TRIGGER_HOUR_UTC, 2);

    const result = await runCredentialsHealthCheck(pool, now);

    expect(result.skipped_today).toBe(true);
    expect(raise).not.toHaveBeenCalled();
  });

  it('故意失效凭据（NotebookLM）→ P0 飞书告警 + P0 Brain task 创出来', async () => {
    const pool = makePool();
    const now = utcDate(TRIGGER_HOUR_UTC, 1);

    global.fetch.mockResolvedValue({ json: async () => ({ ok: false, error: 'cookie expired' }) });
    const result = await runCredentialsHealthCheck(pool, now);

    expect(result.skipped_window).toBe(false);
    expect(result.skipped_today).toBe(false);

    // 验证飞书告警
    expect(raise).toHaveBeenCalledWith('P0', 'cred_health_notebooklm', expect.stringContaining('NotebookLM'));
    // 验证 Brain task
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      priority: 'P0',
      task_type: 'credentials_health',
    }));
  });

  it('巡检不读 Claude 凭据，不请求旧桥全量账号，现役凭据失效仍告警', async () => {
    const pool = makePool({ accounts: [
      { account_id: 'codex-team1', provider: 'codex', status: 'key_expired', consecutive_failures: 3 },
    ] });
    global.fetch.mockResolvedValue({ json: async () => ({ ok: true }) });
    const { results } = await runCredentialsHealthCheck(pool, utcDate(TRIGGER_HOUR_UTC, 1));
    expect(results).not.toHaveProperty('claude');
    expect(readFileSync).not.toHaveBeenCalled();
    expect(existsSync).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toContain('/notebook/auth-check');
    expect(raise).toHaveBeenCalledWith('P0', 'cred_health_codex', expect.stringContaining('team1'));
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ priority: 'P0' }));
  });

  it('所有凭据健康 → 只有 P2 发布器提醒，不创建 task', async () => {
    const pool = makePool();
    const now = utcDate(TRIGGER_HOUR_UTC, 1);

    global.fetch.mockImplementation(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ ok: true }),
    }));

    await runCredentialsHealthCheck(pool, now);

    // 只有 P2 发布器提醒
    const nonP2Alerts = raise.mock.calls.filter(c => c[0] !== 'P2');
    expect(nonP2Alerts).toHaveLength(0);
    // 不创建任务（发布器提醒 taskPriority=null）
    expect(createTask).not.toHaveBeenCalled();
  });

  it('去重：同凭据 24h 内只告警一次', async () => {
    const pool = makePool();
    const now = utcDate(TRIGGER_HOUR_UTC, 1);

    // 故意让 NotebookLM 失败
    global.fetch.mockImplementation(() => Promise.resolve({
      json: () => Promise.resolve({ ok: false, error: 'expired' }),
    }));
    await runCredentialsHealthCheck(pool, now);
    const firstCount = raise.mock.calls.length;

    await runCredentialsHealthCheck(makePool(), now);

    expect(raise.mock.calls.length).toBe(firstCount);
  });
});
