import qaAuthor from '../scripts/fleet-worker/qa-author-contract.cjs';
import { isCommanderVerification } from './lib/commander-verification-transport.js';
import {LINUX_POOL_EXECUTOR_KIND} from './linux-pool/task-authority.js';
/**
 * executor-contracts.js
 *
 * 执行者活性合同统一模块（T1）
 * 架构文档：docs/architecture/2026-07-10-executor-liveness-contract/architecture.md
 *
 * 现役执行者按本机进程、有头会话、桥接、外部worker及专属controller各自探活
 * - probe(task, ctx) → 'alive' | 'dead' | 'unknown'
 * - unknown 一律 fail-open：不杀 + console.warn
 * - assessTaskLiveness 是守护刀的唯一入口（T2 接入，T1 建模块）
 *
 */

import { execSync } from 'child_process';
import { execFileSync } from 'node:child_process';
import { probeCodexReviewLock } from './lib/codex-review-liveness.js';
import { EXECUTOR_KIND_FOR_TASK_TYPE, EXTERNALLY_EXECUTED_TASK_TYPES, isExternalWorkerTask } from './lib/task-type-registry.js';
import { sshTargetFor, resolvePrimaryWorkerId, resolveMachineId, listComputeWorkerIds } from './machine-registry.js';
import { SSH_BASE_ARGS } from './lib/ssh-args.js';

export const OPENCLAW_AGENT_EXECUTOR_KIND = 'openclaw-agent';
export const SCRIPT_EXECUTOR_KIND = 'script';
// 仅保留旧执行体的历史判活兼容；新建与认领入口均已关闭。
export const CODING_WORKFLOW_RUNNER_EXECUTOR_KIND = 'coding-workflow-runner';

export const VALID_EXECUTOR_KINDS = [
  LINUX_POOL_EXECUTOR_KIND,
  'phone-ssh-controller',
  'app-server-controller',
  'preview-janitor',
  'image-janitor',
  'brain-local',
  'headed-session',
  'bridge',
  'external-worker',
  'codex-review-local',
  OPENCLAW_AGENT_EXECUTOR_KIND,
  SCRIPT_EXECUTOR_KIND,
];

// ─── 打标映射（各派发点用的快查表）────────────────────────────────────────────
// task_type → kind 来自注册表（铁律 76cb816c，lib/task-type-registry.js 的 `executor` 字段）
// ——不再在本文件手抄，守卫①对本文件的豁免已撤（Task 6）。特殊 key __bridge_path /
// __local_spawn 代表路由路径（非 task_type），由注册表覆盖不到，本文件自己补两个 sentinel。
export const EXECUTOR_KIND_FOR = Object.freeze({
  ...EXECUTOR_KIND_FOR_TASK_TYPE,
  __bridge_path: 'bridge',
  __local_spawn: 'brain-local',
});

/** 派发时只使用现役注册表映射；未知类型没有执行体。 */
export function resolveExecutorKind(task) {
  if (isCommanderVerification(task)) return OPENCLAW_AGENT_EXECUTOR_KIND;
  return Object.prototype.hasOwnProperty.call(EXECUTOR_KIND_FOR, task?.task_type)
    ? EXECUTOR_KIND_FOR[task.task_type] : null;
}

/** 判活只认持久化的执行体，未知历史值沿用unknown处理。 */
export function resolveLivenessKind(task) {
  if (isCommanderVerification(task)) return OPENCLAW_AGENT_EXECUTOR_KIND;
  return task?.executor_kind || null;
}

// ─── 外部执行体统一谓词 ──────────────────────────────────────────────────────
// 外部执行体 = 进程不在 Brain 本机的活：本机查进程/日志/派发回执恒为空，
// 启动同步与运行期探针不得据此判死回队——生死交给各自专属收割/对账
// （openclaw-agent-reaper / script-reaper 读远端 .exit；device_job 走认领新鲜度 + 超时兜底）。
// 集合全部从注册表派生（铁律 76cb816c）。

/** 外部执行体类型在注册表里声明的 executor_kind（当前 = openclaw-agent / script）。 */
export const EXTERNALLY_EXECUTED_KINDS = Object.freeze([
  ...new Set(EXTERNALLY_EXECUTED_TASK_TYPES.map((t) => EXECUTOR_KIND_FOR_TASK_TYPE[t]).filter(Boolean)),
]);

/**
 * task_type 属外部执行体类型，或库里持久化的 executor_kind 属外部执行体 kind。
 * 按 task_type 判是为了覆盖「ssh 派发在途、executor_kind 尚未落库」的窗口（0929 87c9a08b 网关慢 4 分钟）。
 */
export function isExternallyExecuted(task) {
  if (!task) return false;
  if (isExternalWorkerTask(task)) return true;
  // 独立补测与普通 codex_test_gen 共用类型，仅登记并认领的子单交由 Worker 回执判活。
  const binding = task.payload?.registered_qa_author;
  if (binding && task.parent_task_id && task.payload.routing_receipt_id && qaAuthor.matchesChild(task, binding)) return true;
  // 受管编码的持久化执行体由实际 Worker 派发写入，原 run 归签名 Worker 回执裁决。
  if (task.task_type === 'codex_dev' && task.executor_kind === 'external-worker') return true;
  if (isCommanderVerification(task)) return true;
  // audit是通用类型；只有网关私有authority铸造并持久化的kind才交专用controller。
  if (task.executor_kind === LINUX_POOL_EXECUTOR_KIND) return true;
  // runner 认领时显式写入的 kind；task_type=data 是通用类型，只能按持久化 kind 判。
  if (task.executor_kind === CODING_WORKFLOW_RUNNER_EXECUTOR_KIND) return true;
  if (EXTERNALLY_EXECUTED_TASK_TYPES.includes(task.task_type)) return true;
  // 历史缓存记录不再来自现役registry，仍不能被本机孤儿探针回队。
  return task.executor_kind === 'preview-janitor'
    || (Boolean(task.executor_kind) && EXTERNALLY_EXECUTED_KINDS.includes(task.executor_kind));
}

export const EXECUTOR_CONTRACTS = {
  [LINUX_POOL_EXECUTOR_KIND]: { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  // runner 自带收尾对账（终态 409 重新认领、启动对账 runner_lost），Brain 不替它判生死。
  [CODING_WORKFLOW_RUNNER_EXECUTOR_KIND]: { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  // 手机租约与容量由认证远端退出/解锁回执结算，超时不能回队。
  'phone-ssh-controller': { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  // 固定HTTP回执由专属controller收割；本机进程与时间均不能证明远端删除状态。
  'app-server-controller': { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  'image-janitor': { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  'preview-janitor': { probe: async () => 'unknown', staleMinutes: null, onStale: 'none' },
  /**
   * brain-local: Brain 直接 spawn 的本地进程（cecelia-run / codex exec）
   * 活性：activeProcesses pid kill -0
   */
  'brain-local': {
    probe: async (task, ctx) => {
      const info = ctx?.activeProcesses?.get(task.id);
      if (!info) return 'unknown';
      // bridge 路径不走 pid 探活（LangGraph/bridge 自管活性）
      if (info.bridge) return 'unknown';
      // docker-executor 派发的 cecelia-task-* 容器：docker ps 前缀匹配探活
      if (info.docker) {
        const short12 = String(task.id).replace(/-/g, '').slice(0, 12);
        try {
          const out = execSync(
            `docker ps --filter "name=cecelia-task-${short12}" --format "{{.Names}}"`,
            { encoding: 'utf-8', timeout: 5000, stdio: 'pipe' }
          ).trim();
          return out ? 'alive' : 'dead';
        } catch {
          return 'unknown';
        }
      }
      const pid = info.pid;
      if (!pid || typeof pid !== 'number' || pid <= 0) return 'unknown';
      try {
        process.kill(pid, 0);
        return 'alive';
      } catch {
        return 'dead';
      }
    },
    staleMinutes: 60,
    onStale: 'fail',
  },

  /**
   * codex-review-local: triggerCodexReview 直接 spawn 的 detached codex
   * （REVIEW_TASK_TYPES）。活性：/tmp/codex-review-locks/<taskId>.lock ——
   * spawn 前写、error/exit handler 删，存在即在跑（决策 9befa9c3）。
   */
  'codex-review-local': {
    probe: async (task, _ctx) => probeCodexReviewLock(task.id),
    staleMinutes: 90,
    onStale: 'requeue',
  },

  /**
   * headed-session: 交互 claude 认领的任务
   * 活性：claimed_by 进程/tmux 存活 + git/CI 活动
   * 保守实现：无法确认时返回 unknown（fail-open，绝不误杀）
   */
  'headed-session': {
    probe: async (task, _ctx) => {
      if (!task.claimed_by) return 'unknown';
      // tmux/进程探活：claimed_by 格式 "session:<name>" 或 "pid:<n>"
      const claimedBy = String(task.claimed_by);
      try {
        if (claimedBy.startsWith('pid:')) {
          const pid = parseInt(claimedBy.slice(4), 10);
          if (pid > 0) {
            try { process.kill(pid, 0); return 'alive'; } catch { /* fall through to tmux check */ }
          }
        }
        if (claimedBy.startsWith('session:') || claimedBy.startsWith('tmux:')) {
          const sessionName = claimedBy.replace(/^(session:|tmux:)/, '');
          try {
            execFileSync('tmux', ['has-session', '-t', sessionName], {
              timeout: 3000, stdio: 'pipe',
            });
            return 'alive';
          } catch { /* session gone */ }
        }
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
    staleMinutes: 120,
    onStale: 'release-claim-and-alert',
  },

  /**
   * bridge: cecelia-bridge 派发（initiative_plan/initiative_verify 等）
   * 活性：execution_attempts 递增 / last_attempt_at 在宽限期内
   * 注：staleness 判断已在 assessTaskLiveness 的 staleMinutes 窗口里统一处理
   */
  'bridge': {
    probe: async (task, _ctx) => {
      // bridge 的活性信号来自 last_attempt_at 近期有更新
      const lastAttempt = task.last_attempt_at ? new Date(task.last_attempt_at) : null;
      if (!lastAttempt || isNaN(lastAttempt.getTime())) return 'unknown';
      const minutesSince = (Date.now() - lastAttempt.getTime()) / 60000;
      // 宽限 60min：与 staleMinutes 对齐，让 assessTaskLiveness 做最终裁决
      return minutesSince < 60 ? 'alive' : 'dead';
    },
    staleMinutes: 60,
    onStale: 'requeue',
  },

  /** 外部领单者不在Brain本机；护照活性只认同owner/claim epoch的有限租约。 */
  'external-worker': {
    probe: async (task, ctx) => {
      if (!isExternalWorkerTask(task)) return 'alive';
      if (task.executor_kind !== 'external-worker' || !task.claimed_by || !task.claimed_at || !ctx?.pool?.query) return 'unknown';
      const { rows } = await ctx.pool.query(
        `SELECT l.lease_until > NOW() AS lease_active
         FROM task_leases l JOIN tasks t ON t.id = l.task_id
         WHERE t.id = $1 AND t.status = 'in_progress' AND t.claimed_by = $2
           AND t.executor_kind = 'external-worker'
           AND l.claimer = t.claimed_by AND l.claimed_at = t.claimed_at
           AND l.released_at IS NULL`,
        [task.id, task.claimed_by],
      );
      return rows[0]?.lease_active === true ? 'alive' : 'unknown';
    },
    // 期限由公共lease reaper裁决，未知/过期都不能据本机无PID回队。
    staleMinutes: null,
    onStale: 'never',
  },

  /**
   * openclaw-agent: Brain 经 ssh 在 MMV(us-mac-m4) 起的 `openclaw agent` 进程。
   * 活性：远端 ~/brain-runs/<run_id>.exit 存在 → 进程已结束（dead，等收割）；
   * 不存在但 .pid 存活 → alive；ssh 拿不到答案 → unknown（fail-open）。
   * staleMinutes 45 = AGENT_TIMEOUT 1800s + 余量；onStale 'fail'（守护刀只认 fail/requeue/release-claim-and-alert）。
   */
  'openclaw-agent': {
    probe: async (task, _ctx) => {
      const runId = task?.payload?.run_id;
      if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId)) return 'unknown';
      let target;
      try { target = sshTargetFor(resolvePrimaryWorkerId()); } catch { return 'unknown'; }
      const remote = `if [ -f ~/brain-runs/${runId}.exit ]; then cat ~/brain-runs/${runId}.exit; elif [ -f ~/brain-runs/${runId}.pid ] && kill -0 "$(cat ~/brain-runs/${runId}.pid)" 2>/dev/null; then echo RUNNING; else echo NO_EXIT; fi`;
      try {
        const out = String(execFileSync('ssh', [
          ...SSH_BASE_ARGS, target, remote,
        ], { encoding: 'utf-8', timeout: 15000, stdio: 'pipe' })).trim();
        if (out === 'RUNNING') return 'alive';
        if (out === 'NO_EXIT') return 'unknown';
        return 'dead';
      } catch {
        return 'unknown';
      }
    },
    staleMinutes: 45,
    onStale: 'fail',
  },

  /**
   * script: Brain 经 ssh 在跑场机（payload.host）上起的确定性脚本（script_run，棒 3）。
   * 活性：远端 ~/brain-runs/<script_run_id>.exit 存在 → 已结束（dead，等收割）；.pid 存活 → alive；
   * 拿不到答案（host 缺失/非跑场机/run_id 非法/ssh 失败）一律 unknown（fail-open，绝不误杀，
   * 也绝不向非跑场机发 ssh）。staleMinutes 75 = 最长 timeout 3600s + 15 分钟余量；onStale 'fail'。
   */
  [SCRIPT_EXECUTOR_KIND]: {
    probe: async (task, _ctx) => {
      const runId = task?.payload?.script_run_id;
      if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes('..')) return 'unknown';
      const hostId = resolveMachineId(task?.payload?.host);
      if (!hostId || !listComputeWorkerIds().includes(hostId)) return 'unknown';
      let target;
      try { target = sshTargetFor(hostId); } catch { return 'unknown'; }
      const remote = `if [ -f ~/brain-runs/${runId}.exit ]; then cat ~/brain-runs/${runId}.exit; elif [ -f ~/brain-runs/${runId}.pid ] && kill -0 "$(cat ~/brain-runs/${runId}.pid)" 2>/dev/null; then echo RUNNING; else echo NO_EXIT; fi`;
      try {
        const out = String(execFileSync('ssh', [
          ...SSH_BASE_ARGS, target, remote,
        ], { encoding: 'utf-8', timeout: 15000, stdio: 'pipe' })).trim();
        if (out === 'RUNNING') return 'alive';
        if (out === 'NO_EXIT') return 'unknown';
        return 'dead';
      } catch {
        return 'unknown';
      }
    },
    staleMinutes: 75,
    onStale: 'fail',
  },
};

// ─── 守护刀唯一入口 ────────────────────────────────────────────────────────────

/**
 * assessTaskLiveness(task, ctx) — 守护刀的唯一活性判断入口（T2 各守护刀接入）
 *
 * @param {object} task  DB task 行（含 id/executor_kind/updated_at/last_attempt_at/claimed_by）
 * @param {object} ctx   运行上下文（activeProcesses Map 等）
 * @returns {Promise<{verdict:'alive'|'dead'|'unknown', reason?:string, kind?:string, onStale?:string}>}
 *
 * unknown 一律 fail-open（不杀 + console.warn）
 */
export async function assessTaskLiveness(task, ctx) {
  const kind = resolveLivenessKind(task);

  if (!kind) {
    console.warn(
      `[executor-contracts] assessTaskLiveness: task=${task.id} executor_kind=null (legacy) — fail-open`
    );
    return { verdict: 'unknown', reason: 'no_executor_kind' };
  }

  const contract = EXECUTOR_CONTRACTS[kind];
  if (!contract) {
    console.warn(
      `[executor-contracts] assessTaskLiveness: task=${task.id} executor_kind=${kind} unknown — fail-open`
    );
    return { verdict: 'unknown', reason: 'unknown_kind' };
  }

  let verdict;
  try {
    verdict = await contract.probe(task, ctx);
  } catch (err) {
    console.warn(
      `[executor-contracts] probe failed task=${task.id} kind=${kind}: ${err.message} — fail-open`
    );
    return { verdict: 'unknown', reason: 'probe_error', kind, onStale: contract.onStale };
  }

  if (verdict === 'unknown') {
    console.warn(
      `[executor-contracts] task=${task.id} kind=${kind} probe=unknown — fail-open (not killing)`
    );
    // TODO(T2): emit cecelia_events 告警
    return { verdict: 'unknown', reason: 'probe_unknown', kind, onStale: contract.onStale };
  }

  const staleMinutes = contract.staleMinutes;

  // staleMinutes=null → 不走超时窗口判断（外部worker和专属controller）
  if (verdict === 'dead' && staleMinutes !== null) {
    const updatedAt = task.updated_at ? new Date(task.updated_at) : null;
    if (updatedAt && !isNaN(updatedAt.getTime())) {
      const minutesSince = (Date.now() - updatedAt.getTime()) / 60000;
      if (minutesSince < staleMinutes) {
        return { verdict: 'alive', reason: 'within_stale_window', kind, onStale: contract.onStale };
      }
    }
  }

  return { verdict, kind, onStale: contract.onStale, staleMinutes };
}
