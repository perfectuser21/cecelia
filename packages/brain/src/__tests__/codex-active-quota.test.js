import { expect, it } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildCodexLedgerFromQuota } from '../llm-capacity.js';
import { CODEX_TEAM_HOMES } from '../llm-caller.js';
import { normalizeWhamUsage } from '../model-accounts-usage-probe.js';
import { runModelAccountsCollector } from '../ops-model-accounts-collector.js';
import { createQuotaLedgerLoader } from '../orchestrator/preflight/account-quota-ledger.js';

const now = Date.now();
const row = (id, pct) => ({
  account_id: 'codex-' + id, provider: 'codex', status: 'ok',
  last_checked_at: new Date(now), seven_day_pct: pct, consecutive_failures: 0,
});

async function capacity(rows) {
  const load = createQuotaLedgerLoader({ query: async () => ({ rows }), now: () => now });
  return buildCodexLedgerFromQuota(await load());
}

it('G5 耗尽、失败和缺账不能提供可用容量', async () => {
  const rows = [row('team1', 100), ...[2, 3, 4, 5].map(n => ({
    ...row('team' + n, 8), consecutive_failures: 1,
  }))];
  const ledger = await capacity(rows);
  expect(ledger.available_count).toBe(0);
  expect(ledger.unknown_count).toBe(1);
  expect(ledger.accounts.map(a => a.name)).toEqual(['team1', 'team6']);
});

it('G5 过期和读取失败的旧低用量单列为未知', async () => {
  const ledger = await capacity([
    { ...row('team1', 3), last_checked_at: new Date(now - 86400000) },
    { ...row('team6', 5), consecutive_failures: 1 },
  ]);
  expect(ledger).toMatchObject({ available_count: 0, unknown_count: 2, total_count: 2 });
});

it('G5 采集与调用只用现役池，team6 的单周窗写入后可用', async () => {
  expect(CODEX_TEAM_HOMES).toEqual(['.codex-team1', '.codex-team6'].map(dir => join(homedir(), dir)));
  const writes = [];
  const pool = { query: async (_, params) => writes.push(params) };
  const probed = [];
  await runModelAccountsCollector(pool, {
    force: true, only: 'codex',
    fetchUsage: async account => {
      probed.push(account.account_id);
      return normalizeWhamUsage({ rate_limit: {
        primary_window: { limit_window_seconds: 604800, used_percent: 37, reset_after_seconds: 86400 },
        secondary_window: null,
      } }, now);
    },
  });
  expect(probed).toEqual(['codex-team1', 'codex-team6']);
  const weekly = writes.find(params => params[0] === 'codex-team6');
  expect(weekly.slice(3, 7)).toEqual([null, 37, null, new Date(now + 86400000).toISOString()]);
  const ledger = await capacity([row('team1', 100), row('team6', weekly[4])]);
  expect(ledger.accounts.filter(a => a.available).map(a => a.name)).toEqual(['team6']);
});
