import { ACTIVE_CODEX_TEAMS } from '../model-accounts.js';
import { createQuotaLedgerLoader } from '../orchestrator/preflight/account-quota-ledger.js';
import { clearLlmCapacityCache } from '../llm-capacity.js';

function resetSeconds(resetAt, now) {
  if (!resetAt) return null;
  const ms = new Date(resetAt).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil((ms - now) / 1000)) : null;
}

async function codexUsage(pool) {
  const now = Date.now();
  const snapshot = await createQuotaLedgerLoader({ pool, now: () => now })();
  if (snapshot.degraded && snapshot.degradedReason !== 'ledger_empty') throw new Error('quota_ledger_unavailable');
  return Object.fromEntries(ACTIVE_CODEX_TEAMS.map(accountId => {
    const { verdict, reason } = snapshot.verdictFor(accountId);
    const row = verdict === 'unknown' || reason === 'credential_invalid' ? null : snapshot.rowFor(accountId);
    return [accountId, {
      accountId, verdict, reason,
      primaryUsedPct: row?.five_hour_pct ?? null,
      primaryResetSeconds: resetSeconds(row?.reset_at, now),
      secondaryUsedPct: row?.seven_day_pct ?? null,
      secondaryResetSeconds: resetSeconds(row?.seven_day_reset_at, now),
      codeReviewUsedPct: null,
      tokenExpired: reason === 'credential_invalid',
    }];
  }));
}

export function registerAccountUsageRoutes(router, pool, rateLimit) {
  // 旧客户端仍会轮询这些地址。退役入口明确返回空结果，避免缓存失效触发 Claude OAuth 查询。
  router.get('/account-usage', (_req, res) => res.json({ ok: true, retired: true, usage: {} }));
  router.post('/account-usage/refresh', (_req, res) => res.json({
    ok: true, retired: true, usage: {}, recommended: null,
  }));
  router.get('/account/best', (_req, res) => res.json({
    ok: true, retired: true, account: null, model: null,
  }));
  router.get('/slot-recommendation', rateLimit, (_req, res) => res.json({
    ok: true, retired: true, recommended_slots: null, formula: null,
    inputs: { remaining_requests: null, remaining_hours: null, avg_requests_per_task: null, available_accounts: 0 },
    updated_at: new Date().toISOString(),
  }));

  router.get('/codex-usage', async (_req, res) => {
    try {
      res.json({ ok: true, usage: await codexUsage(pool), cached: false });
    } catch {
      res.status(503).json({ ok: false, error: 'quota_ledger_unavailable' });
    }
  });

  router.post('/codex-usage/refresh', rateLimit, async (_req, res) => {
    try {
      const { runModelAccountsCollector } = await import('../ops-model-accounts-collector.js');
      await runModelAccountsCollector(pool, { only: 'codex' });
      clearLlmCapacityCache();
      res.json({ ok: true, usage: await codexUsage(pool) });
    } catch {
      res.status(503).json({ ok: false, error: 'quota_refresh_failed' });
    }
  });
}
