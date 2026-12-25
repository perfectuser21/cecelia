/**
 * Zombie Sweep Module
 *
 * 主动周期性巡检：
 * 1. Stale Worktree  — 对应任务已完成/失败的 git worktree
 * 2. Stale Lock Slot — 对应进程已消亡的 /tmp/cecelia-locks/slot-*
 *
 * 安全规则：
 * - 当前 worktree（self）不删
 * - 30 分钟内创建的 worktree 有 grace period
 */

import { execSync } from 'child_process';
import { existsSync, readdirSync, rmSync, readFileSync, statSync } from 'fs';
import path from 'path';
import pool from './db.js';
import { anyProcessHasCwdUnder } from './platform-utils.js';
import { findTaskIdForWorktree, isWorktreeActive } from './zombie-cleaner.js';
import { withLock } from './utils/cleanup-lock.js';

const GRACE_PERIOD_MS = 30 * 60 * 1000; // 30 minutes
const LOCK_SLOT_DIR = '/tmp/cecelia-locks';

/**
 * Check if a PID is alive using kill -0
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the main repo root path
 * @returns {string|null}
 */
function getMainRepoPath() {
  try {
    return execSync('git rev-parse --show-toplevel', {
      encoding: 'utf8',
      timeout: 5000
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Get the current worktree path (self)
 * @returns {string|null}
 */
function getCurrentWorktreePath() {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

/**
 * Parse `git worktree list --porcelain` output
 * @param {string} output
 * @returns {Array<{path: string, branch: string, bare: boolean}>}
 */
function parseWorktreeList(output) {
  const worktrees = [];
  const blocks = output.trim().split('\n\n');

  for (const block of blocks) {
    const lines = block.trim().split('\n');
    const wt = {};
    for (const line of lines) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace('refs/heads/', '');
      else if (line === 'bare') wt.bare = true;
    }
    if (wt.path) worktrees.push(wt);
  }

  return worktrees;
}

/**
 * Dimension 1: Stale Worktree Cleanup
 *
 * 扫描 git worktree 列表，交叉比对 DB 中 in_progress 任务。
 * 对应任务已完成/失败/隔离或不存在 → git worktree remove --force
 *
 * @returns {Promise<{checked: number, removed: number, skipped: number, errors: string[]}>}
 */
async function sweepStaleWorktrees() {
  const result = { checked: 0, removed: 0, skipped: 0, errors: [] };

  const mainRepoPath = getMainRepoPath();
  if (!mainRepoPath) {
    result.errors.push('Cannot determine main repo path');
    return result;
  }

  const selfPath = getCurrentWorktreePath();

  // Get all worktrees
  let worktrees;
  try {
    const output = execSync('git worktree list --porcelain', {
      encoding: 'utf8',
      timeout: 10000,
      cwd: mainRepoPath
    });
    worktrees = parseWorktreeList(output);
  } catch (err) {
    result.errors.push(`git worktree list failed: ${err.message}`);
    return result;
  }

  // Skip main worktree (first entry = main)
  const nonMainWorktrees = worktrees.filter((wt, idx) => idx !== 0);

  if (nonMainWorktrees.length === 0) {
    return result;
  }

  // Get in_progress tasks from DB — both branch match (Channel 1) + UUID match (Channel 2)
  // Channel 1 保留 payload.branch 匹配向后兼容；Channel 2 靠 .dev-mode UUID + mtime 信号
  // 解决 payload.branch 字段覆盖率不足（大量 task 无此字段）导致漏检的问题
  let inProgressBranches;
  let inProgressTaskIds;
  try {
    const dbResult = await pool.query(
      `SELECT payload->>'branch' AS branch, id
       FROM tasks
       WHERE status = 'in_progress'`
    );
    inProgressBranches = new Set(dbResult.rows.filter(r => r.branch).map(r => r.branch));
    inProgressTaskIds = new Set(dbResult.rows.map(r => r.id));
  } catch (err) {
    result.errors.push(`DB query failed: ${err.message}`);
    return result;
  }

  for (const wt of nonMainWorktrees) {
    result.checked++;

    // Safety: skip self
    if (selfPath && wt.path === selfPath) {
      result.skipped++;
      continue;
    }

    // Safety: grace period — skip worktrees created < 30 min ago
    try {
      const stat = statSync(wt.path);
      const ageMs = Date.now() - stat.birthtimeMs;
      if (ageMs < GRACE_PERIOD_MS) {
        result.skipped++;
        continue;
      }
    } catch {
      // Can't stat → assume it's stale, proceed
    }

    // Channel 1: branch match（向后兼容，payload.branch 有值时命中）
    if (wt.branch && inProgressBranches.has(wt.branch)) {
      result.skipped++;
      continue;
    }

    // Channel 2: .dev-mode UUID match + mtime 短路
    // 覆盖 payload.branch 为空的大量 task（Phase B2 forensic 发现 30-50% 漏检）
    const taskId = findTaskIdForWorktree(wt.path);
    if (taskId && inProgressTaskIds.has(taskId) && isWorktreeActive(wt.path)) {
      result.skipped++;
      continue;
    }

    // Safety: 有未提交改动的 worktree 不删（数据丢失防护，2026-07-09 真实丢过一次工作）
    // 检查本身失败（如 .git 损坏）也保守 skip，不冒险删除
    try {
      const gitStatus = execSync(`git -C "${wt.path}" status --porcelain`, {
        encoding: 'utf8',
        timeout: 10000
      }).trim();
      if (gitStatus) {
        console.log(`[zombie-sweep] Skip ${wt.path}: 有未提交改动，不删`);
        result.skipped++;
        continue;
      }
    } catch (err) {
      console.log(`[zombie-sweep] Skip ${wt.path}: git status 检查失败（${err.message}），保守不删`);
      result.skipped++;
      continue;
    }

    // Guard C: 活任务/活进程双检查（Guard A 语义盲区：全 commit 的活跃 worktree 在 Guard A 眼里干净可删）
    // 07-10 实证：有头会话全部 commit 后 .dev-mode mtime 过期，Channel 2 miss，Guard A 通过 → 连删两次
    //
    // C-1: owning-task 检查（in_progress 无需 mtime，或 claimed_by 非空）
    if (taskId && inProgressTaskIds.has(taskId)) {
      // Task in_progress 但 isWorktreeActive 已过期（mtime stale），补正交保护
      console.log(`[zombie-sweep] Guard C-1: skip ${wt.path} — task ${taskId} in_progress (mtime-exempt)`);
      result.skipped++;
      continue;
    }
    try {
      let isClaimed = false;
      if (taskId) {
        const r = await pool.query(
          `SELECT id FROM tasks WHERE id = $1 AND claimed_by IS NOT NULL`,
          [taskId]
        );
        isClaimed = r.rows.length > 0;
      }
      if (!isClaimed && wt.branch) {
        const r = await pool.query(
          `SELECT id FROM tasks WHERE payload->>'branch' = $1 AND claimed_by IS NOT NULL`,
          [wt.branch]
        );
        isClaimed = r.rows.length > 0;
      }
      if (isClaimed) {
        console.log(`[zombie-sweep] Guard C-1: skip ${wt.path} — task is claimed`);
        result.skipped++;
        continue;
      }
    } catch (err) {
      console.log(`[zombie-sweep] Guard C-1: claimed_by check failed (${err.message}), 保守 skip`);
      result.skipped++;
      continue;
    }
    // C-2: 活进程持有 cwd 检查
    try {
      if (anyProcessHasCwdUnder(wt.path)) {
        console.log(`[zombie-sweep] Guard C-2: skip ${wt.path} — live process holds cwd`);
        result.skipped++;
        continue;
      }
    } catch (err) {
      console.log(`[zombie-sweep] Guard C-2: cwd check failed (${err.message}), 保守 skip`);
      result.skipped++;
      continue;
    }

    // Remove stale worktree — 持锁互斥（cleanup-lock 跨 zombie-cleaner / cecelia-run trap 等）
    const removed = await withLock({}, async () => {
      try {
        execSync(`git worktree remove --force "${wt.path}"`, {
          encoding: 'utf8',
          timeout: 15000,
          cwd: mainRepoPath
        });
        console.log(`[zombie-sweep] Removed stale worktree: ${wt.path} (branch: ${wt.branch || 'detached'})`);
        return true;
      } catch (err) {
        const msg = `Failed to remove worktree ${wt.path}: ${err.message}`;
        result.errors.push(msg);
        console.error(`[zombie-sweep] ${msg}`);
        return false;
      }
    });
    if (removed) result.removed++;
    else if (removed === null) {
      console.log(`[zombie-sweep] Skipping ${wt.path} — cleanup-lock contention`);
    }
  }

  return result;
}

async function sweepOrphanProcesses() {
  return { status: 'retired', checked: 0, killed: 0, errors: [] };
}

/**
 * Dimension 2: Stale Lock Slot Cleanup
 *
 * 扫描 /tmp/cecelia-locks/slot-* 下的 info.json。
 * PID 不存在 → 删除整个 slot 目录。
 *
 * @returns {Promise<{checked: number, removed: number, errors: string[]}>}
 */
async function sweepStaleLockSlots() {
  const result = { checked: 0, removed: 0, errors: [] };

  if (!existsSync(LOCK_SLOT_DIR)) {
    return result;
  }

  let slots;
  try {
    slots = readdirSync(LOCK_SLOT_DIR).filter(name => name.startsWith('slot-'));
  } catch (err) {
    result.errors.push(`Failed to read lock slot dir: ${err.message}`);
    return result;
  }

  for (const slot of slots) {
    const slotPath = path.join(LOCK_SLOT_DIR, slot);
    const infoPath = path.join(slotPath, 'info.json');
    result.checked++;

    if (!existsSync(infoPath)) {
      // No info.json — stale slot, remove
      try {
        rmSync(slotPath, { recursive: true, force: true });
        result.removed++;
        console.log(`[zombie-sweep] Removed lock slot (no info.json): ${slotPath}`);
      } catch (err) {
        result.errors.push(`Failed to remove slot ${slotPath}: ${err.message}`);
      }
      continue;
    }

    // Parse info.json to get PID
    let info;
    try {
      info = JSON.parse(readFileSync(infoPath, 'utf8'));
    } catch {
      // Corrupt info.json — remove slot
      try {
        rmSync(slotPath, { recursive: true, force: true });
        result.removed++;
      } catch { /* ignore */ }
      continue;
    }

    const pid = info.pid ? parseInt(info.pid, 10) : null;

    if (!pid || !isPidAlive(pid)) {
      try {
        rmSync(slotPath, { recursive: true, force: true });
        result.removed++;
        console.log(`[zombie-sweep] Removed stale lock slot (PID ${pid} dead): ${slotPath}`);
      } catch (err) {
        const msg = `Failed to remove slot ${slotPath}: ${err.message}`;
        result.errors.push(msg);
        console.error(`[zombie-sweep] ${msg}`);
      }
    }
  }

  return result;
}

/**
 * Sweep stale worktrees and lock slots.
 * Non-blocking: exceptions in one dimension don't affect others.
 * Results are written to working_memory for dashboard display.
 *
 * @returns {Promise<Object>} Sweep result summary
 */
async function zombieSweep() {
  const startedAt = new Date().toISOString();
  const sweepResult = {
    started_at: startedAt,
    completed_at: null,
    worktrees: { checked: 0, removed: 0, skipped: 0, errors: [] },
    processes: await sweepOrphanProcesses(),
    lock_slots: { checked: 0, removed: 0, errors: [] }
  };

  console.log('[zombie-sweep] Starting zombie sweep...');

  // Dimension 1: Stale Worktrees
  try {
    sweepResult.worktrees = await sweepStaleWorktrees();
  } catch (err) {
    sweepResult.worktrees.errors.push(`Unexpected error: ${err.message}`);
    console.error('[zombie-sweep] Worktree sweep failed:', err.message);
  }

  // Dimension 2: Stale Lock Slots
  try {
    sweepResult.lock_slots = await sweepStaleLockSlots();
  } catch (err) {
    sweepResult.lock_slots.errors.push(`Unexpected error: ${err.message}`);
    console.error('[zombie-sweep] Lock slot sweep failed:', err.message);
  }

  sweepResult.completed_at = new Date().toISOString();

  const summary = `worktrees: ${sweepResult.worktrees.removed} removed, ` +
    `lock_slots: ${sweepResult.lock_slots.removed} removed`;
  console.log(`[zombie-sweep] Sweep complete. ${summary}`);

  // Write result to working_memory
  try {
    await pool.query(
      `INSERT INTO working_memory (key, value_json, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()`,
      ['zombie_sweep_result', sweepResult]
    );
  } catch (err) {
    console.error('[zombie-sweep] Failed to write working_memory:', err.message);
  }

  return sweepResult;
}

/**
 * Get the last zombie sweep status from working_memory.
 * @returns {Promise<Object|null>}
 */
async function getZombieSweepStatus() {
  try {
    const result = await pool.query(
      'SELECT value_json, updated_at FROM working_memory WHERE key = $1',
      ['zombie_sweep_result']
    );
    if (result.rows.length === 0) {
      return null;
    }
    return {
      last_sweep: result.rows[0].value_json,
      updated_at: result.rows[0].updated_at
    };
  } catch (err) {
    console.error('[zombie-sweep] Failed to read working_memory:', err.message);
    return null;
  }
}

export {
  zombieSweep,
  getZombieSweepStatus,
  // Export internals for testing
  sweepStaleWorktrees,
  sweepOrphanProcesses,
  sweepStaleLockSlots,
  parseWorktreeList,
  isPidAlive,
  GRACE_PERIOD_MS,
  LOCK_SLOT_DIR
};
