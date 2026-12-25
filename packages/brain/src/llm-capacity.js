import { ACTIVE_CODEX_TEAMS } from './model-accounts.js';
import { homedir } from 'os';
import { join } from 'path';

const CACHE_TTL_MS = 60 * 1000;

export const CODEX_ACCOUNTS = ACTIVE_CODEX_TEAMS.map(name => ({
  vendor: 'codex', name, home: join(homedir(), `.codex-${name}`),
}));

const GROK_ACCOUNTS = [
  { vendor: 'grok', name: 'grok', home: join(homedir(), '.grok') },
];

let _cachedSnapshot = null;
let _cachedAt = 0;

function buildVendorLedger(vendor, accounts, error = null) {
  const available = accounts.filter((account) => account.available);
  return {
    vendor,
    available_count: available.length,
    ...(vendor === 'codex' && { unknown_count: accounts.filter(a => a.verdict === 'unknown').length }),
    total_count: accounts.length,
    poller: error ? 'error' : 'ok',
    error,
    accounts,
  };
}

function buildCapacityDigest(snapshot) {
  const digest = { sampled_at: snapshot.sampled_at, sentinel: snapshot.sentinel, vendors: {} };
  for (const [vendor, ledger] of Object.entries(snapshot.vendors)) {
    digest.vendors[vendor] = {
      available_count: ledger.available_count,
      total_count: ledger.total_count,
      ...(ledger.unknown_count != null && { unknown_count: ledger.unknown_count }),
      poller: ledger.poller,
    };
  }
  return digest;
}

// Codex 仅统计确认可用的账号。Grok 探针没有用量字段，沿用其原有兜底策略。
function buildLedgerFromQuota(vendor, accounts, quotaSnapshot) {
  const rows = accounts.map((account) => {
    const v = quotaSnapshot?.verdictFor?.(account.name)
      ?? { verdict: 'unknown', reason: 'no_quota_snapshot', pct: null };
    return {
      ...account,
      verdict: v.verdict,
      available: vendor === 'codex' ? v.verdict === 'usable' : v.verdict !== 'unusable',
      used_percent: v.pct ?? null,
      source: `ledger:${v.verdict}:${v.reason}`,
    };
  });
  return buildVendorLedger(vendor, rows, quotaSnapshot?.degradedReason ?? null);
}

/** 导出供单测直接喂裁决，不必起库。 */
export function buildCodexLedgerFromQuota(quotaSnapshot) {
  return buildLedgerFromQuota('codex', CODEX_ACCOUNTS, quotaSnapshot);
}

export function buildGrokLedgerFromQuota(quotaSnapshot) {
  return buildLedgerFromQuota('grok', GROK_ACCOUNTS, quotaSnapshot);
}

// 账本装载器懒建：模块顶层不碰 pool，单测才能不起库直接 import 纯函数。
let _quotaLoader = null;
async function loadQuotaSnapshot() {
  try {
    if (!_quotaLoader) {
      const [{ createQuotaLedgerLoader }, { default: pool }] = await Promise.all([
        import('./orchestrator/preflight/account-quota-ledger.js'),
        import('./db.js'),
      ]);
      _quotaLoader = createQuotaLedgerLoader({ pool });
    }
    return await _quotaLoader();
  } catch (error) {
    // 装载器自身起不来（db 模块导入失败等）。**绝不能让 vendor 塌成「一个号都没有」**——
    // 那会把「读不到配额」和「这家压根没号」混为一谈，正是本次要修的同一类塌陷
    // （查询层面的失败由 loader 自己管，15 分钟后转 fail-closed，轮不到这里）。
    // 退回 unknown 弃权，但把降级原因留在 poller/error 上，别让它悄悄过去。
    return {
      degraded: true,
      degradedReason: `quota_loader_unavailable:${String(error?.message ?? error).slice(0, 120)}`,
      verdictFor: () => ({ verdict: 'unknown', reason: 'quota_loader_unavailable', pct: null }),
    };
  }
}

async function pollCodexLedger() {
  return buildCodexLedgerFromQuota(await loadQuotaSnapshot());
}

async function pollGrokLedger() {
  return buildGrokLedgerFromQuota(await loadQuotaSnapshot());
}

export function chooseGuidedExecutor(taskType, budgetState, snapshot) {
  if (!snapshot?.vendors) return null;
  const vendors = snapshot?.vendors || {};
  const codexAvailable = (vendors.codex?.available_count || 0) > 0;
  const grokAvailable = (vendors.grok?.available_count || 0) > 0;

  if (codexAvailable) {
    return { executor: 'codex', level: 'L2_primary_codex', reason: 'primary_vendor_available' };
  }
  if (grokAvailable) {
    return { executor: 'grok', level: 'L4_grok_fallback', reason: 'all_metered_vendors_unavailable' };
  }

  return {
    executor: 'codex',
    level: 'L4_fail_open',
    reason: 'llm_capacity_exhausted_fail_open',
  };
}

export async function getLlmCapacitySnapshot(opts = {}) {
  const forceRefresh = opts.forceRefresh === true;
  const now = Date.now();
  if (!forceRefresh && _cachedSnapshot && (now - _cachedAt) < CACHE_TTL_MS) {
    return _cachedSnapshot;
  }

  const errors = [];
  const vendors = {};

  try {
    vendors.codex = await pollCodexLedger();
  } catch (error) {
    errors.push(`codex:${error.message}`);
    vendors.codex = buildCodexLedgerFromQuota({ degradedReason: error.message });
  }

  try {
    vendors.grok = await pollGrokLedger();
  } catch (error) {
    errors.push(`grok:${error.message}`);
    vendors.grok = buildVendorLedger('grok', [], error.message);
  }

  const activeEntries = Object.entries(vendors);
  // 账本装载器正常返回 degradedReason 时不会抛异常，依然必须显示降级。
  for (const [vendor, ledger] of activeEntries) {
    const detail = `${vendor}:${ledger.error}`;
    if (ledger.poller === 'error' && ledger.error && !errors.includes(detail)) errors.push(detail);
  }
  const activeLedgers = activeEntries.map(([, ledger]) => ledger);
  const anyAvailable = activeLedgers.some((ledger) => ledger.available_count > 0);
  const sentinel = errors.length > 0 ? 'degraded' : (anyAvailable ? 'ok' : 'exhausted');
  const snapshot = {
    sampled_at: new Date().toISOString(),
    cache_ttl_ms: CACHE_TTL_MS,
    healthy: sentinel === 'ok',
    sentinel,
    errors,
    vendors,
  };

  _cachedSnapshot = snapshot;
  _cachedAt = now;
  return snapshot;
}

export function summarizeLlmCapacity(snapshot) {
  if (!snapshot) return null;
  return buildCapacityDigest(snapshot);
}

export function clearLlmCapacityCache() {
  _cachedSnapshot = null;
  _cachedAt = 0;
  _quotaLoader = null;
}
