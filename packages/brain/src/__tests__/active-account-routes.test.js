import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerAccountUsageRoutes } from '../routes/account-usage.js';

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('../host-exec.js', () => ({ buildHostCmd: cmd => cmd, defaultExecAsync: exec }));

const app = express();
const pool = { query: vi.fn() };
registerAccountUsageRoutes(app, pool, (_req, _res, next) => next());

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('禁止访问外部服务'); }));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('GET 只读现役账本，七日单窗不虚构 5h，陈旧读数不显示为可用', async () => {
  pool.query.mockResolvedValue({ rows: [
    { account_id: 'codex-team2', provider: 'codex', status: 'ok', last_checked_at: new Date(), five_hour_pct: 8 },
    { account_id: 'codex-team1', provider: 'codex', status: 'ok', last_checked_at: new Date(0), five_hour_pct: 1 },
    { account_id: 'codex-team6', provider: 'codex', status: 'ok', last_checked_at: new Date(), seven_day_pct: 26 },
  ] });
  const { body } = await request(app).get('/codex-usage').expect(200);
  expect(Object.keys(body.usage)).toEqual(['team1', 'team6']);
  expect(body.usage.team1).toMatchObject({ verdict: 'unknown', primaryUsedPct: null });
  expect(body.usage.team6).toMatchObject({ verdict: 'usable', primaryUsedPct: null, secondaryUsedPct: 26 });
  expect(exec).not.toHaveBeenCalled();
});

it('POST 只刷新现役 Codex，读回存储的快照', async () => {
  exec.mockResolvedValue(JSON.stringify({ seven_day: { usage_percent: 20 } }));
  pool.query.mockResolvedValue({ rows: [] });
  const { body } = await request(app).post('/codex-usage/refresh').expect(200);
  expect(exec.mock.calls.map(([cmd]) => cmd.split(' ').at(-1))).toEqual([
    '~/.codex-team1/auth.json', '~/.codex-team6/auth.json',
  ]);
  expect(pool.query.mock.calls.at(-1)[0]).toContain('FROM ops_model_accounts');
  expect(body.usage.team6).toMatchObject({ verdict: 'unknown', secondaryUsedPct: null });
});

it('退役入口不再主动探测或推荐旧账号', async () => {
  for (const path of ['/account-usage', '/account/best', '/slot-recommendation']) {
    const { body } = await request(app).get(path).expect(200);
    expect(body.retired).toBe(true);
  }
  const { body } = await request(app).post('/account-usage/refresh').expect(200);
  expect(body).toMatchObject({ retired: true, usage: {}, recommended: null });
  expect(exec).not.toHaveBeenCalled();
  expect(pool.query).not.toHaveBeenCalled();
});
