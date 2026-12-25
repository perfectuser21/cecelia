import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  checkCredentialExpiry, checkAndAlertExpiringCredentials, scanAuthLayerHealth,
  recoverAuthQuarantinedTasks, cleanupDuplicateRescueTasks,
} from '../credential-expiry-checker.js';
import goals from '../routes/goals.js';
import infra from '../routes/infra-status.js';
import pool from '../db.js';
import { sendBark } from '../notifier.js';
import { createTask } from '../actions.js';

const { existsSync, readFileSync } = vi.hoisted(() => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(() => '{}'),
}));
vi.mock('fs', () => ({ default: { existsSync, readFileSync }, existsSync, readFileSync }));
vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));
vi.mock('../actions.js', () => ({ createTask: vi.fn() }));
vi.mock('../notifier.js', () => ({ sendBark: vi.fn() }));
vi.mock('../okr-tick.js', () => ({}));
vi.mock('../nightly-tick.js', () => ({}));
vi.mock('../event-bus.js', () => ({}));
vi.mock('../circuit-breaker.js', () => ({}));
vi.mock('../alertness/index.js', () => ({}));
vi.mock('../dispatch-stats.js', () => ({}));
vi.mock('../task-cleanup.js', () => ({}));
vi.mock('../tick.js', () => ({}));
vi.mock('../proposal.js', () => ({}));
vi.mock('../docker-runtime-probe.js', () => ({}));
vi.mock('../orchestrator/production-transport.js', () => ({}));
vi.mock('../fleet-resource-cache.js', () => ({}));

const app = express();
app.use('/api/brain', goals);
app.use('/api/brain/credentials', infra);
app.use('/api/brain/infra-status', infra);
const retired = { status: 'retired', reason: 'claude_channel_retired', checked: 0, checked_at: null };

beforeEach(() => vi.clearAllMocks());

function expectNoInspection() {
  expect(existsSync).not.toHaveBeenCalled();
  expect(readFileSync).not.toHaveBeenCalled();
  expect(sendBark).not.toHaveBeenCalled();
  expect(createTask).not.toHaveBeenCalled();
}

describe('Claude Code OAuth 巡检退役', () => {
  it('显式传入历史账号也不会检查文件或发告警', async () => {
    const accounts = ['account1', 'account2', 'account3'];
    const result = checkCredentialExpiry(accounts);
    const alert = await checkAndAlertExpiringCredentials(pool, accounts);
    expectNoInspection();
    expect(result).toMatchObject({ ...retired, accounts: [], criticalAccounts: [], alertNeeded: false });
    expect(alert).toMatchObject({ ...retired, alerted: 0, skipped: 0 });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('认证探针保留现役告警，排除历史 Claude 账号', async () => {
    pool.query.mockResolvedValueOnce({ rows: [
      { account: 'account1', fail_count: '5' },
      { account: 'claude-account2', fail_count: '8' },
      { account: 'account3', fail_count: '6' },
      { account: 'codex-team1', fail_count: '4' },
    ] }).mockResolvedValue({ rows: [] });
    const result = await scanAuthLayerHealth(pool);
    expect(result).toMatchObject({ alerted: 1, accounts: [{ account: 'codex-team1', fail_count: 4 }] });
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.not.stringContaining('.claude-'),
      payload: expect.objectContaining({ account: 'codex-team1' }),
    }));
  });

  it('未检查不能触发旧 Tick 恢复或取消隔离任务', async () => {
    expect(await recoverAuthQuarantinedTasks(pool)).toEqual({
      skipped: 'claude_channel_retired', recovered: 0, taskIds: [],
    });
    expect(await cleanupDuplicateRescueTasks(pool)).toEqual({
      skipped: 'claude_channel_retired', cancelled: 0, branches: 0,
    });
    expect(pool.query).not.toHaveBeenCalled();
    expectNoInspection();
  });

  it('现役恢复入口仍拒绝已熔断的账号', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ account_id: 'codex-team1' }] });
    const { body } = await request(app).post('/api/brain/credentials/recover').expect(409);
    expect(body).toMatchObject({ recovered: 0, skipped: 'auth circuit still open for: codex-team1' });
    expect(pool.query).toHaveBeenCalledTimes(1);
    expectNoInspection();
  });

  it('状态页保留响应字段且明确未检查', async () => {
    const { body } = await request(app).get('/api/brain/credentials/status').expect(200);
    expect(body).toMatchObject({ ...retired, success: true, accounts: [], alert_needed: false, critical_count: 0 });
    expectNoInspection();
  });

  it.each(['credentials', 'infra-status'])('%s/check 不扫描或告警', async prefix => {
    const { body } = await request(app).post(`/api/brain/${prefix}/check`).expect(200);
    expect(body).toMatchObject({ ...retired, alerted: 0, skipped: 0, accounts: [], critical_count: 0 });
    expectNoInspection();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('健康页保留熔断与失败统计，OAuth 未检查', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ account_id: 'account1', is_auth_failed: true, fetched_at: 'last' }] })
      .mockResolvedValueOnce({ rows: [{ account: 'account1', auth_fail_count: '4' }] });
    const { body } = await request(app).get('/api/brain/credentials/health').expect(200);
    expect(body).toMatchObject({
      healthy: false, auth_fail_total_24h: 4, claude_oauth: retired,
      accounts: [{
        account_id: 'account1', is_auth_failed: true, last_checked: 'last', auth_fail_count_24h: 4,
        token_status: 'retired', token_expires_at: null, token_remaining_hours: null,
      }],
    });
    expectNoInspection();
  });
});
