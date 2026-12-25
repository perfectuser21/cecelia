/**
 * credentials-health-scheduler.js
 *
 * 凭据健康巡检调度器（Gate 5）
 *
 * 每天北京时间凌晨 03:00（UTC 19:00）巡检所有凭据：
 *   1. NotebookLM  — 通过 bridge 调用 notebooklm auth check --test
 *   2. Codex — 只读现役账号采集账本
 *   3. 发布器 cookies — 周期性 P2 提醒人工核查（Windows PC 不可远程访问）
 *
 * 告警级别（via raise()）：
 *   - 已过期 / 检查失败  → P0 告警 + 创建 P0 Brain task
 *   - 发布器定期提醒     → P2（每次巡检日写一次）
 *
 * 去重：同凭据同级别每日只告警一次（内存 Map，Brain 重启清零；每日 cron 只跑一次保证幂等）
 */

import { ACTIVE_CODEX_TEAMS } from './model-accounts.js';
import { createQuotaLedgerLoader } from './orchestrator/preflight/account-quota-ledger.js';
import { raise } from './alerting.js';
import { createTask } from './actions.js';

// ── 触发时间窗口：UTC 19:00 = 北京时间 03:00 ─────────────────────────────────

export const TRIGGER_HOUR_UTC = 19;
export const TRIGGER_WINDOW_MINUTES = 5;

// ── 服务地址 ──────────────────────────────────────────────────────────────────

const BRIDGE_URL = process.env.EXECUTOR_BRIDGE_URL || 'http://localhost:3457';
const PUBLISHER_PLATFORMS = ['douyin', 'xiaohongshu', 'zhihu', 'weibo', 'toutiao', 'kuaishou', 'wechat'];

// ── 内存去重：key → 上次告警时间戳 ────────────────────────────────────────────

const _alertDedup = new Map();
const ALERT_DEDUP_MS = 24 * 60 * 60 * 1000; // 24h 内同凭据同级别只告警一次

/** 测试用：重置去重缓存 */
export function _resetAlertDedup() { _alertDedup.clear(); }

// ── 时间窗口判断 ──────────────────────────────────────────────────────────────

/**
 * 判断是否在每日巡检窗口内（UTC 19:00~19:05）
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isInCredentialsHealthWindow(now = new Date()) {
  return now.getUTCHours() === TRIGGER_HOUR_UTC && now.getUTCMinutes() < TRIGGER_WINDOW_MINUTES;
}

// ── 去重检查 ──────────────────────────────────────────────────────────────────

/**
 * 检查今天是否已运行过凭据巡检（DB 去重，任务 type=credentials_health）
 * @param {import('pg').Pool} pool
 * @returns {Promise<boolean>}
 */
export async function hasTodayCredentialsCheck(pool) {
  try {
    const { rows } = await pool.query(
      `SELECT id FROM cecelia_events
       WHERE event_type = 'credentials_health_completed'
         AND source = 'credentials-health-scheduler'
         AND created_at >= CURRENT_DATE::timestamptz
         AND created_at < (CURRENT_DATE + INTERVAL '1 day')::timestamptz
       LIMIT 1`
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

// ── 凭据检查函数 ──────────────────────────────────────────────────────────────

/**
 * 检查 NotebookLM auth 状态（通过 cecelia-bridge 真调 API）
 * @returns {Promise<{ok: boolean, error?: string, elapsed_ms?: number}>}
 */
export async function checkNotebookLmAuth() {
  try {
    const resp = await fetch(`${BRIDGE_URL}/notebook/auth-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(35000),
    });
    const data = await resp.json();
    return data;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function checkCodexAuth(pool) {
  const snapshot = await createQuotaLedgerLoader({ pool })();
  return ACTIVE_CODEX_TEAMS.map(account => {
    const { verdict, reason } = snapshot.verdictFor(account);
    if (reason === 'credential_invalid') return { account, status: 'expired' };
    return { account, status: snapshot.degraded || verdict === 'unknown' ? 'unknown' : 'ok' };
  });
}

// ── 告警 + 任务创建 ───────────────────────────────────────────────────────────

/**
 * 发送告警并创建 Brain 任务（内存去重）
 * @param {string} credKey  - 去重 key（如 "notebooklm", "codex"）
 * @param {'P0'|'P1'|'P2'} level
 * @param {string} message  - 告警消息
 * @param {'P0'|'P1'|'P2'|null} taskPriority - null 表示不创建任务
 */
async function alertAndMaybeCreateTask(credKey, level, message, taskPriority = null) {
  const dedupKey = `${credKey}_${level}`;
  const lastAlert = _alertDedup.get(dedupKey);
  if (lastAlert && (Date.now() - lastAlert) < ALERT_DEDUP_MS) {
    return;
  }
  _alertDedup.set(dedupKey, Date.now());

  await raise(level, `cred_health_${credKey}`, message);

  if (taskPriority) {
    try {
      await createTask({
        source: 'scheduler',
        source_id: `credentials-health:${credKey}:${new Date().toISOString().slice(0, 10)}`,
        title: `[凭据刷新][${taskPriority}] ${credKey}`,
        task_type: 'credentials_health',
        priority: taskPriority,
        created_by: 'credentials-health-scheduler',
        trigger_source: 'brain_auto',
        allow_unscoped: true,
        tags: ['credential-alert', 'auto-generated'],
        payload: { credential: credKey, alert_message: message },
      });
    } catch (err) {
      console.error(`[cred-health] 创建任务失败 (${credKey}):`, err.message);
    }
  }
}

// ── 主调度入口 ────────────────────────────────────────────────────────────────

/**
 * 每天凌晨 03:00（北京时间）运行一次凭据健康巡检
 * @param {import('pg').Pool} pool
 * @param {Date} [now]
 * @returns {Promise<{skipped_window: boolean, skipped_today: boolean, results?: object}>}
 */
export async function runCredentialsHealthCheck(pool, now = new Date()) {
  if (!isInCredentialsHealthWindow(now)) {
    return { skipped_window: true, skipped_today: false };
  }

  try {
    if (await hasTodayCredentialsCheck(pool)) {
      return { skipped_window: false, skipped_today: true };
    }
  } catch { /* 去重失败不阻止执行 */ }

  console.log('[cred-health] 开始凭据健康巡检...');
  const results = {};

  // ── 1. NotebookLM ──────────────────────────────────────────────────────────
  try {
    const nlm = await checkNotebookLmAuth();
    results.notebooklm = nlm;
    if (!nlm.ok) {
      await alertAndMaybeCreateTask(
        'notebooklm', 'P0',
        `🚨 NotebookLM 凭据已过期/失效！去家里电脑跑 'notebooklm login' 然后重启 brain。错误: ${nlm.error || 'auth failed'}`,
        'P0'
      );
    } else {
      console.log('[cred-health] ✅ NotebookLM auth ok');
    }
  } catch (err) {
    console.error('[cred-health] NotebookLM 检查异常:', err.message);
    results.notebooklm = { ok: false, error: err.message };
  }

  try {
    results.codex = await checkCodexAuth(pool);
    const failed = results.codex.filter(a => a.status === 'expired');
    if (failed.length > 0) {
      const names = failed.map(a => a.account).join(', ');
      await alertAndMaybeCreateTask(
        'codex', 'P0', `Codex 账号 [${names}] 凭据失效，请检查采集宿主上的登录状态。`, 'P0'
      );
    }
  } catch (err) {
    console.error('[cred-health] Codex 检查异常:', err.message);
    results.codex = { error: err.message };
  }

  // ── 3. 发布器 cookies（Windows PC，无法远程检查，发 P2 定期提醒）─────────────
  try {
    results.publishers = { platforms: PUBLISHER_PLATFORMS, status: 'manual_check_required' };
    await alertAndMaybeCreateTask(
      'publishers', 'P2',
      `📋 发布器 cookie 周期性提醒（${PUBLISHER_PLATFORMS.join(' / ')}）。` +
      `去 Windows PC 打开各平台主页验证登录状态；失效则用 Playwright 重新录制 cookie。`,
      null
    );
  } catch (err) {
    console.error('[cred-health] 发布器提醒失败:', err.message);
  }

  // ── 记录本次巡检（事件账本去重 sentinel，不伪造可执行 task）────────────────
  try {
    await pool.query(
      `INSERT INTO cecelia_events (event_type, source, payload)
       VALUES ('credentials_health_completed', 'credentials-health-scheduler', $1::jsonb)`,
      [
        JSON.stringify({ results, checked_at: now.toISOString() }),
      ]
    );
  } catch (err) {
    console.warn('[cred-health] 记录巡检结果失败 (non-fatal):', err.message);
  }

  console.log('[cred-health] 凭据健康巡检完成');
  return { skipped_window: false, skipped_today: false, results };
}
