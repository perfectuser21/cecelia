import { createTask } from './actions.js';
import { CLAUDE_CHANNEL_RETIRED_CODE } from './lib/claude-channel.js';

export const CLAUDE_OAUTH_STATUS = Object.freeze({
  status: 'retired',
  reason: CLAUDE_CHANNEL_RETIRED_CODE,
  checked: 0,
  checked_at: null,
});

export function checkCredentialExpiry() {
  return { ...CLAUDE_OAUTH_STATUS, accounts: [], alertNeeded: false, criticalAccounts: [] };
}

export async function checkAndAlertExpiringCredentials() {
  return { ...CLAUDE_OAUTH_STATUS, alerted: 0, skipped: 0 };
}

// 旧 Tick 的两种自动写入均以本地 OAuth 检查通过为前提。未检查不能视为健康。
export async function recoverAuthQuarantinedTasks() {
  return { skipped: CLAUDE_CHANNEL_RETIRED_CODE, recovered: 0, taskIds: [] };
}

export async function cleanupDuplicateRescueTasks() {
  return { skipped: CLAUDE_CHANNEL_RETIRED_CODE, cancelled: 0, branches: 0 };
}

export async function cancelCredentialAlertTasks(pool) {
  try {
    const result = await pool.query(`
      UPDATE tasks
      SET status = 'cancelled',
          updated_at = NOW(),
          metadata = jsonb_set(
            COALESCE(metadata, '{}'::jsonb),
            '{cancel_reason}',
            '"credential_alert_channel_migrated_to_raise"'
          )
      WHERE (
        tags @> ARRAY['credential-alert']::text[]
        OR title LIKE '%凭据告警%'
        OR title LIKE '%credential-alert%'
      )
        AND status IN ('quarantined', 'queued')
      RETURNING id
    `);
    if (result.rowCount > 0) {
      console.log(`[credential-checker] 🧹 批量取消 ${result.rowCount} 个凭据告警任务（已迁移至 raise() 通道）`);
    }
    return { cancelled: result.rowCount, taskIds: result.rows.map(r => r.id) };
  } catch (err) {
    console.error('[credential-checker] cancelCredentialAlertTasks 失败 (non-fatal):', err.message);
    return { cancelled: 0, taskIds: [] };
  }
}

const AUTH_FAIL_RATE_THRESHOLD = 3;

export async function scanAuthLayerHealth(pool) {
  let failStats;
  try {
    const result = await pool.query(`
      SELECT
        payload->>'dispatched_account' AS account,
        COUNT(*) AS fail_count
      FROM tasks
      WHERE payload->>'failure_class' = 'auth'
        AND updated_at > NOW() - INTERVAL '4 hours'
      GROUP BY payload->>'dispatched_account'
      HAVING COUNT(*) >= $1
    `, [AUTH_FAIL_RATE_THRESHOLD]);
    failStats = result.rows.filter(row => !/^(?:claude-)?account\d+$/.test(row.account));
  } catch (err) {
    console.error('[auth-layer-probe] 查询失败 (non-fatal):', err.message);
    return { scanned: 0, alerted: 0, accounts: [] };
  }

  let alerted = 0;
  const alertedAccounts = [];

  for (const row of failStats) {
    const account = row.account || 'unknown';
    const failCount = parseInt(row.fail_count, 10);

    try {
      // 防重：6 小时内已有未处理的同账号速率告警任务
      const existing = await pool.query(
        `SELECT id FROM tasks
         WHERE title LIKE $1
           AND status IN ('queued', 'in_progress')
           AND created_at > NOW() - INTERVAL '6 hours'
         LIMIT 1`,
        [`%[auth-rate-alert]%${account}%`]
      );
      if (existing.rows.length > 0) {
        continue;
      }

      await createTask({
        title: `[P1][auth-rate-alert] ${account} 近4小时 auth 失败 ${failCount} 次，超过阈值 ${AUTH_FAIL_RATE_THRESHOLD}`,
        description: `账号 ${account} 在过去 4 小时内出现 ${failCount} 次认证失败。请检查 /api/brain/credentials/health 的熔断状态、执行器认证配置和网络连接。`,
        task_type: 'research',
        priority: 'P1',
        tags: ['auth-layer-alert', 'auto-generated', account],
        payload: {
          auth_rate_alert: true,
          account,
          fail_count_4h: failCount,
          threshold: AUTH_FAIL_RATE_THRESHOLD,
          alert_reason: 'auth_fail_rate_exceeded',
        },
      });

      alerted++;
      alertedAccounts.push({ account, fail_count: failCount });
      console.log(`[auth-layer-probe] ⚠️ ${account} 近4小时 auth 失败 ${failCount} 次，已创建 P1 告警`);
    } catch (err) {
      console.error(`[auth-layer-probe] 创建告警任务失败 (${account}):`, err.message);
    }
  }

  return { scanned: failStats.length, alerted, accounts: alertedAccounts };
}
