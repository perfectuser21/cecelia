import { studioOwners } from './studio-owners.js';
import studio from '../../scripts/fleet-worker/studio-disk.cjs';
import {getFleetStatus} from '../fleet-resource-cache.js';
import {projectGpuObservation} from '../fleet-gpu-observation.js';
/**
 * Infrastructure Fleet Status routes
 *
 * GET /servers  — 所有设备的 CPU/内存/磁盘/在线状态（通过 Tailscale SSH 采集）
 */

import { Router } from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { exec, execSync } from 'child_process';
import { promisify } from 'util';
import pool from '../db.js';
import { checkAndAlertExpiringCredentials, CLAUDE_OAUTH_STATUS } from '../credential-expiry-checker.js';
import { MACHINES, listComputeWorkerIds } from '../machine-registry.js';

const execAsync = promisify(exec);
const router = Router();

// 设备清单：从 machine-registry.js 派生（SSOT，见该文件顶部决策注释）
export const SERVERS = MACHINES;

// 能跑编程任务的机器（供 fleet-resource-cache 使用）
export const computeServerIds = listComputeWorkerIds;

const DEFAULT_SSH_IDENTITY = () =>
  process.env.CECELIA_SSH_IDENTITY || path.join(process.env.HOME || '', '.ssh', 'air2');

/**
 * 构造探针 ssh 命令(纯函数,可单测)。
 * 约束:容器内 OpenSSH 按 /etc/passwd 找 root 家目录(/root/.ssh 只读且无 key),
 * 不看 $HOME —— 所以 identity 必须显式 -i,known_hosts 必须指向 /dev/null。
 */
export function buildSshCommand(server, cmd, opts = {}) {
  const identityPath = opts.identityPath ?? DEFAULT_SSH_IDENTITY();
  const identityArg = (identityPath && fs.existsSync(identityPath)) ? `-i ${identityPath} ` : '';
  return `ssh ${identityArg}-o ConnectTimeout=5 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes "${server.sshUser}@${server.tailscaleIp}" ${JSON.stringify(cmd)}`;
}

/**
 * 通过 SSH 执行远程命令，超时 5 秒
 */
export async function sshExec(server, cmd) {
  const { stdout } = await execAsync(buildSshCommand(server, cmd), { timeout: 8000 });
  return stdout.trim();
}

/**
 * macOS 真实内存压力（解析 `memory_pressure` 命令的 "System-wide memory free percentage"）。
 *
 * macOS 内存语义跟 Linux 不一样——`os.freemem()` 只返"立即可用 free pages"，
 * inactive + compressor 不算 free 但实际可让位给新进程。所以 `(total - free) / total`
 * 在 macOS 上长期 95%+，跟系统真实压力无关，会让 fleet effective_slots 永远算成 0。
 *
 * @returns {number | null} usagePercent (0-100)，命令失败/解析失败返回 null（caller 应 fallback）
 */
export function readMacOSMemoryUsagePercent(execFn = execSync) {
  try {
    const out = execFn('memory_pressure 2>/dev/null', { timeout: 3000, encoding: 'utf-8' });
    const m = String(out).match(/System-wide memory free percentage:\s*(\d+)%/);
    if (!m) return null;
    const freePct = parseInt(m[1], 10);
    if (Number.isNaN(freePct) || freePct < 0 || freePct > 100) return null;
    return Math.round((100 - freePct) * 10) / 10;
  } catch {
    return null;
  }
}

/**
 * 采集本机状态
 */
export function collectLocalStats() {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const loadAvg = os.loadavg();

  let diskUsage = 0, diskTotal = 'N/A', diskUsed = 'N/A';
  try {
    const diskLine = execSync("df -h / | tail -1", { timeout: 3000, encoding: 'utf-8' }).trim();
    const parts = diskLine.split(/\s+/);
    diskTotal = parts[1] || 'N/A';
    diskUsed = parts[2] || 'N/A';
    diskUsage = parseFloat(parts[4]) || 0;
  } catch { /* ignore */ }

  let memUsagePercent = Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10;
  if (process.platform === 'darwin') {
    const macUsage = readMacOSMemoryUsagePercent();
    if (macUsage !== null) memUsagePercent = macUsage;
  }

  return {
    status: 'online',
    cpu: {
      cores: cpus.length,
      model: cpus[0]?.model || 'Apple M4',
      loadAvg1: Math.round(loadAvg[0] * 100) / 100,
      loadAvg5: Math.round(loadAvg[1] * 100) / 100,
      loadAvg15: Math.round(loadAvg[2] * 100) / 100,
      usagePercent: Math.round((loadAvg[0] / cpus.length) * 1000) / 10,
    },
    memory: {
      totalGB: Math.round(totalMem / 1024 / 1024 / 1024 * 10) / 10,
      usedGB: Math.round((totalMem - freeMem) / 1024 / 1024 / 1024 * 10) / 10,
      usagePercent: memUsagePercent,
    },
    disk: { total: diskTotal, used: diskUsed, usagePercent: diskUsage },
    uptime: os.uptime(),
    platform: `${os.type()} ${os.arch()}`,
    hostname: os.hostname(),
  };
}

/**
 * 通过 SSH 采集远程 Unix/macOS 状态
 */
export async function collectRemoteUnixStats(server) {
  const script = [
    'echo "---HOSTNAME---"; hostname',
    'echo "---UNAME---"; uname -sm',
    'echo "---UPTIME---"; cat /proc/uptime 2>/dev/null || sysctl -n kern.boottime 2>/dev/null || echo "0"',
    'echo "---CPUCOUNT---"; nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo "1"',
    'echo "---LOADAVG---"; cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null || uptime',
    'echo "---MEMINFO---"; cat /proc/meminfo 2>/dev/null || vm_stat 2>/dev/null || echo "N/A"',
    'echo "---DISK---"; df -h / 2>/dev/null | tail -1',
  ].join('; ');

  const output = await sshExec(server, script);
  const sections = {};
  let currentKey = null;
  for (const line of output.split('\n')) {
    const match = line.match(/^---(\w+)---$/);
    if (match) {
      currentKey = match[1];
      sections[currentKey] = '';
    } else if (currentKey) {
      sections[currentKey] += (sections[currentKey] ? '\n' : '') + line;
    }
  }

  const hostname = (sections.HOSTNAME || '').trim();
  const uname = (sections.UNAME || '').trim();
  const cpuCount = Number(sections.CPUCOUNT);
  if (!hostname || !uname || !Number.isSafeInteger(cpuCount) || cpuCount < 1) {
    throw new Error('invalid_ssh_sample');
  }

  // Parse load average
  let loadAvg1 = 0, loadAvg5 = 0, loadAvg15 = 0;
  const loadStr = sections.LOADAVG || '';
  const loadMatch = loadStr.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (loadMatch) {
    loadAvg1 = parseFloat(loadMatch[1]);
    loadAvg5 = parseFloat(loadMatch[2]);
    loadAvg15 = parseFloat(loadMatch[3]);
  }

  // Parse memory
  let totalGB = 0, usedGB = 0, memPercent = 0;
  const memStr = sections.MEMINFO || '';
  if (memStr.includes('MemTotal')) {
    const totalMatch = memStr.match(/MemTotal:\s+(\d+)/);
    const availMatch = memStr.match(/MemAvailable:\s+(\d+)/);
    if (totalMatch) {
      const totalKB = parseInt(totalMatch[1]);
      const availKB = availMatch ? parseInt(availMatch[1]) : totalKB;
      totalGB = Math.round(totalKB / 1024 / 1024 * 10) / 10;
      usedGB = Math.round((totalKB - availKB) / 1024 / 1024 * 10) / 10;
      memPercent = Math.round(((totalKB - availKB) / totalKB) * 1000) / 10;
    }
  } else if (memStr.includes('Pages')) {
    const pageSize = 16384;
    const freePages = parseInt(memStr.match(/Pages free:\s+(\d+)/)?.[1] || '0');
    const activePages = parseInt(memStr.match(/Pages active:\s+(\d+)/)?.[1] || '0');
    const inactivePages = parseInt(memStr.match(/Pages inactive:\s+(\d+)/)?.[1] || '0');
    const wiredPages = parseInt(memStr.match(/Pages wired down:\s+(\d+)/)?.[1] || '0');
    const specPages = parseInt(memStr.match(/Pages speculative:\s+(\d+)/)?.[1] || '0');
    const totalPages = freePages + activePages + inactivePages + wiredPages + specPages;
    const usedPages = activePages + wiredPages;
    totalGB = Math.round(totalPages * pageSize / 1024 / 1024 / 1024 * 10) / 10;
    usedGB = Math.round(usedPages * pageSize / 1024 / 1024 / 1024 * 10) / 10;
    memPercent = totalPages > 0 ? Math.round((usedPages / totalPages) * 1000) / 10 : 0;
  }

  // Parse disk
  let diskTotal = 'N/A', diskUsed = 'N/A', diskPercent = 0;
  const diskLine = (sections.DISK || '').trim();
  if (diskLine) {
    const parts = diskLine.split(/\s+/);
    diskTotal = parts[1] || 'N/A';
    diskUsed = parts[2] || 'N/A';
    diskPercent = parseFloat(parts[4]) || 0;
  }

  // Parse uptime
  let uptime = 0;
  const uptimeStr = (sections.UPTIME || '').trim();
  if (uptimeStr.match(/^\d/)) {
    uptime = parseFloat(uptimeStr);
  } else if (uptimeStr.includes('sec')) {
    const secMatch = uptimeStr.match(/sec\s*=\s*(\d+)/);
    if (secMatch) uptime = Math.floor(Date.now() / 1000) - parseInt(secMatch[1]);
  }

  return {
    status: 'online',
    cpu: { cores: cpuCount, model: uname, loadAvg1, loadAvg5, loadAvg15, usagePercent: Math.round((loadAvg1 / cpuCount) * 1000) / 10 },
    memory: { totalGB, usedGB, usagePercent: memPercent },
    disk: { total: diskTotal, used: diskUsed, usagePercent: diskPercent },
    uptime,
    platform: uname,
    hostname,
  };
}

/**
 * 采集 Windows 设备状态
 */
async function collectRemoteWindowsStats(server) {
  try {
    const output = await sshExec(server, 'hostname && echo ---SEP--- && wmic cpu get NumberOfCores /value && echo ---SEP--- && wmic os get TotalVisibleMemorySize,FreePhysicalMemory /value');
    const parts = output.split('---SEP---');
    const hostname = (parts[0] || '').trim();
    const cpuCores = parseInt((parts[1] || '').match(/NumberOfCores=(\d+)/)?.[1] || '1');

    let totalGB = 0, usedGB = 0, memPercent = 0;
    const totalMemMatch = (parts[2] || '').match(/TotalVisibleMemorySize=(\d+)/);
    const freeMemMatch = (parts[2] || '').match(/FreePhysicalMemory=(\d+)/);
    if (totalMemMatch) {
      const totalKB = parseInt(totalMemMatch[1]);
      const freeKB = freeMemMatch ? parseInt(freeMemMatch[1]) : 0;
      totalGB = Math.round(totalKB / 1024 / 1024 * 10) / 10;
      usedGB = Math.round((totalKB - freeKB) / 1024 / 1024 * 10) / 10;
      memPercent = Math.round(((totalKB - freeKB) / totalKB) * 1000) / 10;
    }

    return {
      status: 'online',
      cpu: { cores: cpuCores, model: 'Windows PC', loadAvg1: 0, loadAvg5: 0, loadAvg15: 0, usagePercent: 0 },
      memory: { totalGB, usedGB, usagePercent: memPercent },
      disk: { total: 'N/A', used: 'N/A', usagePercent: 0 },
      uptime: 0,
      platform: 'Windows',
      hostname,
    };
  } catch {
    throw new Error('SSH connection failed');
  }
}

router.post('/studio-owners', studioOwners(pool));

// GET /servers
router.get('/servers', async (_req, res) => {
  try {
    const fleetById = new Map(getFleetStatus().map(node => [node.id, node]));
    const results = await Promise.allSettled(
      SERVERS.map(async (server) => {
        const base = {
          id: server.id,
          name: server.name,
          location: server.location,
          tailscaleIp: server.tailscaleIp,
          publicIp: server.publicIp || null,
          role: server.role,
          gpu: fleetById.get(server.id)?.gpu ?? projectGpuObservation(null),
        };

        try {
          // Worker 看板与准入共用同机器、有时效的采样；Brain 宿主不是主力 Mac。
          if (server.machineRole === 'primary') {
            const node = fleetById.get(server.id);
            const available = node?.online === true;
            return { ...base,
              ...(server.id === studio.STUDIO ? { studioDisk: studio.projectStudioDisk(node?.studioDisk) } : {}),
              status: available ? 'online' : 'offline',
              error: available ? null : (node?.admission_reason || 'worker_health_unavailable'),
              stats_source: 'fleet-worker', observed_at: node?.observed_at ?? null,
              cpu: available ? { model: null, loadAvg1: null, loadAvg5: null, loadAvg15: null, ...node.cpu } : null,
              memory: available ? { usedGB: null, ...node.memory } : null,
              disk: available ? { total: null, used: null, scope: 'execution_paths', ...node.disk } : null,
              uptime: null, platform: null, hostname: null };
          }
          let stats;
          if (server.isLocal) {
            stats = collectLocalStats();
          } else if (server.isWindows) {
            stats = await collectRemoteWindowsStats(server);
          } else {
            stats = await collectRemoteUnixStats(server);
          }
          return { ...base, ...stats };
        } catch (err) {
          return {
            ...base,
            status: 'offline',
            error: err.message || 'Connection failed',
            cpu: null,
            memory: null,
            disk: null,
            uptime: null,
            platform: null,
            hostname: null,
          };
        }
      })
    );

    const servers = results.map((r) => (r.status === 'fulfilled' ? r.value : { ...SERVERS[0], status: 'error' }));

    res.json({
      servers,
      summary: {
        total: servers.length,
        online: servers.filter((s) => s.status === 'online').length,
        offline: servers.filter((s) => s.status === 'offline').length,
      },
      timestamp: Date.now(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/health', async (req, res) => {
  try {
    const [accountsResult, authFailStats] = await Promise.all([
      pool.query(`
        SELECT account_id, is_auth_failed, auth_fail_resets_at, fetched_at
        FROM account_usage_cache
        ORDER BY account_id
      `),
      pool.query(`
        SELECT
          payload->>'dispatched_account' as account,
          COUNT(*) as auth_fail_count,
          MAX(updated_at) as latest_failure
        FROM tasks
        WHERE payload->>'failure_class' = 'auth'
          AND updated_at > NOW() - INTERVAL '24 hours'
        GROUP BY payload->>'dispatched_account'
      `),
    ]);

    const failStatsByAccount = {};
    for (const row of authFailStats.rows) {
      failStatsByAccount[row.account || 'unknown'] = {
        auth_fail_count_24h: parseInt(row.auth_fail_count, 10),
        latest_failure: row.latest_failure,
      };
    }

    const accounts = accountsResult.rows.map(row => ({
      account_id: row.account_id,
      is_auth_failed: row.is_auth_failed,
      auth_fail_resets_at: row.auth_fail_resets_at,
      last_checked: row.fetched_at,
      token_expires_at: null,
      token_remaining_hours: null,
      token_status: CLAUDE_OAUTH_STATUS.status,
      ...failStatsByAccount[row.account_id],
    }));

    const healthy = accounts.every(a => !a.is_auth_failed);

    res.json({
      healthy,
      claude_oauth: CLAUDE_OAUTH_STATUS,
      accounts,
      auth_fail_total_24h: Object.values(failStatsByAccount).reduce((s, v) => s + v.auth_fail_count_24h, 0),
      checked_at: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /recover
 * 按需触发凭据恢复 — 将因 auth 失败而 quarantined 的业务任务重排队（非 pipeline_rescue）
 * 完整路径: /api/brain/credentials/recover
 *
 * 条件：
 *   - 当前所有账号 is_auth_failed = false（熔断未激活）
 *   - 任务 status=quarantined, failure_class=auth, task_type!=pipeline_rescue
 *   - retry_count < max_retries, updated_at 在 48h 内
 */
router.post('/recover', async (req, res) => {
  try {
    // 检查是否有账号仍处于 auth 熔断状态
    const circuitResult = await pool.query(
      `SELECT account_id FROM account_usage_cache WHERE is_auth_failed = true LIMIT 1`
    );
    if (circuitResult.rows.length > 0) {
      return res.status(409).json({
        recovered: 0,
        skipped: `auth circuit still open for: ${circuitResult.rows.map(r => r.account_id).join(', ')}`,
      });
    }

    // 查询符合条件的 quarantined auth 任务（不依赖 retry_count/max_retries 以兼容旧 schema）
    const candidateResult = await pool.query(
      `SELECT id, title
       FROM tasks
       WHERE status = 'quarantined'
         AND payload->>'failure_class' = 'auth'
         AND task_type != 'pipeline_rescue'
         AND updated_at > NOW() - INTERVAL '48 hours'
       ORDER BY updated_at DESC`
    );

    if (candidateResult.rows.length === 0) {
      return res.json({ recovered: 0, skipped: 'no eligible quarantined auth tasks', taskIds: [] });
    }

    const ids = candidateResult.rows.map(r => r.id);
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');

    // 排除同名任务已在 queued/in_progress 的情况（避免唯一约束冲突）
    await pool.query(
      `UPDATE tasks t
       SET status     = 'queued',
           payload    = (COALESCE(t.payload, '{}'::jsonb) - 'failure_class')
                        || '{"recovery_source":"manual_credentials_recover"}'::jsonb,
           updated_at = NOW()
       WHERE t.id IN (${placeholders})
         AND NOT EXISTS (
           SELECT 1 FROM tasks dup
           WHERE dup.title = t.title
             AND dup.status IN ('queued', 'in_progress')
             AND COALESCE(dup.goal_id, '00000000-0000-0000-0000-000000000000'::uuid)
                 = COALESCE(t.goal_id, '00000000-0000-0000-0000-000000000000'::uuid)
             AND COALESCE(dup.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
                 = COALESCE(t.project_id, '00000000-0000-0000-0000-000000000000'::uuid)
             AND dup.id != t.id
         )`,
      ids
    );

    res.json({
      recovered: ids.length,
      taskIds: ids,
      tasks: candidateResult.rows.map(r => ({ id: r.id, title: r.title })),
      recovered_at: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/check', async (_req, res) => {
  const result = await checkAndAlertExpiringCredentials();
  res.json({ ...result, accounts: [], critical_count: 0 });
});

export default router;
