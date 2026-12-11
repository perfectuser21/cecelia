/**
 * Brain v2 Phase D Part 1.5 — dispatchNextTask 抽出。
 *
 * 原在 tick.js L706-L1115（dispatchNextTask），瘦身抽出独立模块。
 * dev 任务默认走 triggerCeceliaRun 本地 spawn（活性信号已通）；改代码类 dev 任务
 *
 * 模块状态：
 * - `_lastDispatchTime` 私有计时器（旧逻辑只写不读，留作潜在 telemetry hook）
 *
 * 本模块复制 tickLog / logTickDecision 两个 helper（tick.js 内部 helper，无 module 状态依赖），
 * 保持原 [tick]/[dispatch] 日志前缀不变。
 */

import { isCommanderVerification } from './lib/commander-verification-transport.js';
import { isRetiredDecomposition, isRetiredDecompositionReview, parkRetiredDecomposition, parkClaimedRetiredDecomposition, RETIRED_DECOMPOSITION } from './lib/retired-decomposition.js';
import pool from './db.js';
import { getFleetStatus } from './fleet-resource-cache.js';
import { codeTaskIdentitySql, compareCodeTaskIdentity } from './lib/code-task-identity.js';
import { validateScriptPayload } from './lib/script-task-spec.js';
import { finalizeTask } from './lib/task-terminal.js';
import { nativeAgentOwnerSql } from './lib/native-agent-authority.js';
import { transaction } from './execution-directory/store.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './lib/dispatch-receipt-authority.js';
import { isGlobalQuotaCooling, getQuotaCoolingState } from './quota-cooling.js';
import { isDraining, getDrainStartedAt, beginBrainLaunch, finishBrainLaunch } from './drain.js';
import {
  triggerCeceliaRun,
  checkCeceliaRunAvailable,
  killProcessTwoStage,
  getBillingPause,
} from './executor.js';
import { calculateSlotBudget } from './slot-allocator.js';
import { hasScopedManagedCodingAuthority, requestsScopedFleetCoding } from './lib/managed-project-dispatch.js';
import { recoverPausedManagedCodingTask } from './lib/managed-coding-pause.js';
import { isQueuedToonflowCandidate, isQueuedWorkspaceCandidate, prepareQueuedToonflowCandidate,
  prepareQueuedWorkspaceCandidate } from './lib/toonflow-queued-base.js';
import { restoreUnstartedToonflowTask, TOONFLOW_CLAIM_UNCONFIRMED } from './lib/toonflow-dispatch-claim.js';
import { getCurrentResponseLevel } from './alertness/escalation.js';
import { OPENCLAW_PASSTHROUGH_TASK_TYPES, LAYER_RETIRED_TASK_TYPES, getTaskType } from './lib/task-type-registry.js';
import { emit } from './event-bus.js';
import { isAllowed, recordFailure, recordSuccess } from './circuit-breaker.js';
import { publishTaskStarted } from './events/taskEvents.js';
import { recordDispatchResult } from './dispatch-stats.js';
import { recordTaskEventSafe } from './lib/task-event-log.js';
import { startRunForExecResult } from './lib/task-run.js';
import { classifyDispatchReasonCode } from './lib/dispatch-reason-code.js';
import { incrementActionsToday } from './tick-stats.js';
import { updateTask } from './actions.js';
import { selectNextDispatchableTask, processCortexTask } from './dispatch-helpers.js';
import { findDuplicateSibling } from './dispatch-dedup.js';
import { blockTask } from './task-updater.js';
import { raise } from './alerting.js';
import { checkAnchor } from './anchor-check.js';
import { applyDispatchAllocationGuide } from './dispatch-allocation-guide.js';
import { getLlmCapacitySnapshot } from './llm-capacity.js';
import { acquireDeviceLock, releaseDeviceLocksHeldBy } from './device-lock-helpers.js';
import { resourceHealthGate } from './lib/resource-health-gate.js';
import { qiumiRouteHealthGate } from './lib/qiumi-resource-health.js';
import { routeQiumiTask, persistDecision } from './routing/qiumi-router.js';
import { routeSerialOf, findSameSerialBusy } from './routing/qiumi-serial-gate.js';
import { dispatchScriptTask, SCRIPT_BREAKER_KEY } from './script-executor.js';
import { CLAUDE_CHANNEL_RETIRED_CODE } from './lib/claude-channel.js';

/**
 * Brain固定宿主执行面不走Coding Bridge；qiumi使用原生运输并受宿主并发闸约束。
 * 旧Gateway/核验标签只保历史判别，其新执行入口已经退役。
 * 判据由注册表surface派生。
 */
const isOpenclawSurface = task => isCommanderVerification(task) || ['openclaw-agent','native-agent'].includes(getTaskType(task?.task_type)?.surface);
/** script 表面（script_run，棒 3）同样是 Brain 经 ssh 直派跑场机，不经 cecelia-bridge；熔断 key 独立，互不牵连。 */
const isScriptSurface = (type) => getTaskType(type)?.surface === 'script';

const TICK_LAST_DISPATCH_KEY = 'tick_last_dispatch';

// ============================================================
// dispatch-fail-autoblock：连续派发失败自动隔离
// ============================================================
// 连续派发失败次数存储在 tasks.metadata.dispatch_fail_consecutive。
// 达到阈值后自动将 task 置 blocked，防止坏任务持续占据调度器。
// configError / spawn_deduplicated 类型失败不计入计数（非 executor 故障）。
// env DISPATCH_FAIL_AUTOBLOCK_THRESHOLD 可覆盖阈值；非法值（NaN / <1）回退默认 3。
export const DISPATCH_FAIL_AUTOBLOCK_THRESHOLD = (() => {
  const raw = parseInt(process.env.DISPATCH_FAIL_AUTOBLOCK_THRESHOLD || '', 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 3;
})();

// 私有计时器（旧只写不读，保留 hook 给未来 telemetry）
let _lastDispatchTime = 0;

// 设备锁释放（G5 横切件，task 104ab89f）：claim 后 revert/清理路径统一走这里。
// 只有 payload.device_serial 的任务可能持锁——无 serial 直接跳过，不给普通任务加
// DB round-trip。释放失败不致命（sweepStaleDeviceLocks 对账兜底）。
async function releaseDeviceLockIfHeld(task) {
  if (!task?.payload?.device_serial || !task?.id) return;
  try {
    await releaseDeviceLocksHeldBy(task.id);
  } catch (e) {
    console.error(`[dispatch] device lock release failed (non-fatal): ${e.message}`);
  }
}

async function enforceDispatchRoutingReceipt(task) {
  const isCoding = task?.task_type === 'dev'
    || task?.payload?.work_kind === 'coding_mutation';
  if (!isCoding) return;

  const receipt = await readDispatchRoutingReceipt(pool, task);

  try {
    assertDispatchRoutingReceipt(task, receipt, {
      hasV2Run: receipt?.has_v2_run === true,
    });
  } catch (error) {
    if (error?.message !== 'route_violation') throw error;
    try {
      await pool.query(
        `INSERT INTO cecelia_events (event_type,source,payload)
         VALUES ($1,'dispatcher',$2::jsonb)`,
        ['route_violation', JSON.stringify({
          task_id: task?.id ?? null,
          routing_receipt_id: task.payload?.routing_receipt_id ?? null,
          reason_code: 'route_violation',
        })],
      );
    } catch { /* route_violation 保持权威，审计失败不得放行。 */ }
    throw error;
  }
}

// 日志 helper：[tick] 前缀 + Asia/Shanghai 时间戳，与 tick.js 同风格
function tickLog(...args) {
  const ts = new Date().toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
  console.log(`[${ts}]`, ...args);
}

// decision_log 落盘（用于 dispatch 路径排障，CI 可 grep）
async function logTickDecision(trigger, inputSummary, decision, result) {
  await pool.query(`
    INSERT INTO decision_log (trigger, input_summary, llm_output_json, action_result_json, status)
    VALUES ($1, $2, $3, $4, $5)
  `, [
    trigger,
    inputSummary,
    decision,
    result,
    result?.success ? 'success' : 'failed',
  ]);
}

// 6 小时：保守估计——同一件事被重复创建 task 通常在同一批派发/规划动作内发生（分钟级到
// 小时级），6 小时留足余量覆盖"人工补录/次日晨会补建"等滞后场景，同时不至于把几天后
// 恰好撞标题的无关任务误判为重复。暂无更精确的历史撞车时间差数据支撑这个数字，
// 如线上观测到误判率偏高（漏判或错杀）应基于实际案例回填数据后再收紧。
const DUPLICATE_TASK_WINDOW_HOURS = 6;
const DUPLICATE_TASK_TITLE_THRESHOLD = 0.6;

/**
 * 派发前判重：同 task_type 且状态 queued/in_progress 的任务里，
 * 在创建时间窗口内，正式纯代码 multi_task 先按真实任务与绑定来源收据判业务重复；
 * 已验证的不同业务身份独立排队，未知身份和其他任务保留原标题相似规则。
 * 查询失败保守放行（返回 null），
 * 不能因为一次 DB 抖动阻塞整个派发循环。
 */
/** sibling 仍 queued 且创建时间严格晚于候选 → 不挡候选（同时创建或缺时间戳时保持原判重）。 */
function newerQueuedSibling(row, candidate) {
  if (row.sibling_status !== 'queued' || !row.sibling_created_at || !candidate.created_at) return false;
  return new Date(row.sibling_created_at).getTime() > new Date(candidate.created_at).getTime();
}

export async function _internals_findDuplicateTaskSibling(candidate) {
  try {
    const codeMulti = candidate.task_type === 'script_run'
      && candidate.payload?.runtime_requires_llm === false && candidate.payload?.multi_task === true;
    const identityColumns = codeMulti ? `,
              candidate_context.identity AS candidate_identity,
              ${codeTaskIdentitySql('tasks', 'sibling_receipt')} AS code_identity` : '';
    const identityJoins = codeMulti ? `
        LEFT JOIN work_routing_receipts sibling_receipt
          ON sibling_receipt.id::text = tasks.payload->>'routing_receipt_id'
         AND sibling_receipt.task_id = tasks.id
         AND sibling_receipt.canonical_task_type = tasks.task_type
        LEFT JOIN (
          SELECT ${codeTaskIdentitySql('code_candidate', 'candidate_receipt')} AS identity
          FROM tasks code_candidate
          LEFT JOIN work_routing_receipts candidate_receipt
            ON candidate_receipt.id::text = code_candidate.payload->>'routing_receipt_id'
           AND candidate_receipt.task_id = code_candidate.id
           AND candidate_receipt.canonical_task_type = code_candidate.task_type
          WHERE code_candidate.id = $2
        ) candidate_context ON TRUE` : '';
    // 定时实例身份（任务 c8320370）：只认路由收据——source=scheduler 且 source_id=recurring:<模板>:<时间点>
    // 与 payload 一致才算「已验证的定时实例」；payload 自报的 recurring_task_id 可伪造，不作数。
    // script_run 走上面的正式代码身份规则，不在此豁免。
    const recurringCheck = candidate.task_type !== 'script_run';
    const recurringIdentitySql = (alias) => `(SELECT r.source_id FROM work_routing_receipts r
            WHERE r.id::text = ${alias}.payload->>'routing_receipt_id' AND r.task_id = ${alias}.id
              AND r.source = 'scheduler'
              AND r.source_id = 'recurring:' || (${alias}.payload->>'recurring_task_id') || ':' || (${alias}.payload->>'recurring_slot')
            LIMIT 1)`;
    const recurringColumns = recurringCheck ? `,
              ${recurringIdentitySql('tasks')} AS recurring_identity,
              (SELECT ${recurringIdentitySql('rc')} FROM tasks rc WHERE rc.id = $2) AS candidate_recurring_identity` : '';
    // SELECT 列顺序/别名与下方 initiative-lock 查询（"SELECT id, title FROM tasks"）刻意区分，
    // 避免两条查询的 SQL 指纹在测试里按字符串前缀匹配时被混淆（同一 dispatchNextTask 内两条
    // 语义不同的查询都含 "task_type" + "SELECT ... FROM tasks"，纯前缀匹配无法区分）。
    const { rows } = await pool.query(
      `SELECT tasks.id AS id, tasks.title AS title,
              tasks.status AS sibling_status, tasks.created_at AS sibling_created_at${recurringColumns}${identityColumns}
        FROM tasks${identityJoins}
        WHERE tasks.task_type = $1
          AND tasks.status IN ('queued', 'in_progress')
          AND tasks.id != $2
          AND tasks.created_at BETWEEN $3::timestamptz - INTERVAL '${DUPLICATE_TASK_WINDOW_HOURS} hours'
                                    AND $3::timestamptz + INTERVAL '${DUPLICATE_TASK_WINDOW_HOURS} hours'
        LIMIT 20`,
      [candidate.task_type, candidate.id, candidate.created_at]
    );
    const comparable = [];
    for (const row of rows) {
      const identity = compareCodeTaskIdentity(row.candidate_identity, row.code_identity);
      if (identity === 'same') return { ...row, duplicate_reason: 'duplicate_code_task_business_identity_match' };
      if (identity !== 'unknown') continue;
      // 双方都是已验证的定时实例：身份 = 模板 + 时间点，不同即不重复——同批不同模板标题只差几个字，
      // 按标题判会两两互锁、都 queued 谁也派不出去（生产 10-12 00:52）。同模板叠单由定时引擎挡。
      if (row.candidate_recurring_identity && row.recurring_identity) {
        if (row.candidate_recurring_identity === row.recurring_identity) return { ...row, duplicate_reason: 'duplicate_recurring_identity_match' };
        continue;
      }
      // 标题判重只为「让已在办/先来的那个继续走」：更新的 queued sibling 不挡更早的候选，
      // 否则两张同分钟定时单（标题日期/时间 token 占多数）互判重复、都 queued 谁也派不出去（生产 10-12 07:30）。
      if (newerQueuedSibling(row, candidate)) continue;
      comparable.push(row);
    }
    return findDuplicateSibling(candidate.title || '', comparable, {
      threshold: DUPLICATE_TASK_TITLE_THRESHOLD,
      keyFn: (r) => r.title || '',
    });
  } catch (err) {
    console.warn(`[dispatch] duplicate-task lookup failed (non-fatal, fail-open): ${err.message}`);
    // 降级行为不变（仍返回 null 放行），但要计数进滚动统计，
    // 否则这个查询长期挂掉也不会有人发现（静默降级）。
    // recordDispatchResult 自身也走 pool.query——若同一次 DB 抖动导致它也失败，
    // 绝不能让这里的失败向上抛出并破坏 fail-open 承诺，吞掉即可。
    try {
      await recordDispatchResult(pool, false, 'duplicate_check_query_failed');
    } catch (statsErr) {
      console.warn(`[dispatch] recordDispatchResult failed while reporting duplicate_check_query_failed (non-fatal): ${statsErr.message}`);
    }
    return null;
  }
}

/**
 * qiumi_task 专用路由出口（PR3，接线点见 plan 补充四）。
 *
 * 调用位置是死的：候选循环里原子 claim 成功之后、标 in_progress 之前。任务此刻仍是
 * `queued`，这是两件事的前提——persistDecision 的 device/fail 分支带 `AND status='queued'`
 * 的 CAS；并发闸数的是 in_progress 的 openclaw-agent，任务自己不能先被算进去。
 *
 * 本函数自己不 spawn、不改 status：agent 决策落库后交回主流程，由主流程标 in_progress、
 * 读全行、triggerCeceliaRun，spawn 失败也走主流程既有的回滚。
 *
 * @param {object} task - 已 claim 的候选行（可能不含 payload，函数内会重读整行）
 * @param {object} [deps] - { env, actions, holSkipIds, resourceSkipIds, fetchFn, callLLMFn }
 *   资源健康闸挡下的单进 resourceSkipIds（不占 HOL 让位名额），返回 {outcome:'skip', resource:true}。
 * @returns {Promise<{outcome:'return', result:object}|{outcome:'skip', resource?:true}|{outcome:'proceed'}>}
 */
export async function dispatchQiumiTask(task, deps = {}) {
  try {
    return await routeAndPersistQiumi(task, deps);
  } catch (err) {
    // 候选循环不在 postClaimException 的覆盖范围内（同锚点闸分支的处境）：从这里抛出去
    // = claim 永远挂在这条任务上，它再也起不来，整轮派发也跟着断。所以兜住、放掉 claim、
    // 记一笔，然后按 skip 交回循环换下一个候选。
    console.error(`[dispatch] qiumi 路由异常 (task=${task.id}): ${err.message}`);
    try {
      await (await import('./lib/manual-qiumi-dispatch.js')).releaseQiumiClaim(pool, task.id, deps.claimOwner);
    } catch (releaseErr) {
      console.error(`[dispatch] claim 释放失败（非致命，task=${task.id}）: ${releaseErr.message}`);
    }
    try {
      await recordDispatchResult(pool, false, 'qiumi_route_exception', undefined, task.id);
    } catch (statErr) {
      console.error(`[dispatch] 派发统计写入失败（非致命，task=${task.id}）: ${statErr.message}`);
    }
    return { outcome: 'skip' };
  }
}

async function routeAndPersistQiumi(task, deps = {}) {
  const fullTask=(await pool.query('SELECT * FROM tasks WHERE id = $1',[task.id])).rows[0]??task;
  const release=async()=> (await import('./lib/manual-qiumi-dispatch.js')).releaseQiumiClaim(pool,task.id,deps.claimOwner);
  if (task.payload?.execution_mode === 'agents-api-skill' || fullTask.payload?.execution_mode === 'agents-api-skill') {
    // The tick lock expires before the runner's external call; it cannot safely own its lifecycle.
    const parked = await pool.query(`UPDATE tasks SET status='blocked', blocked_reason='agent_skill_dispatch_lifecycle_unsupported',
      blocked_at=NOW(), blocked_until=NULL, updated_at=NOW()
      WHERE id=$1 AND status='queued' AND claimed_by=$2 AND claimed_at=$3::timestamptz
        AND payload->>'execution_mode'='agents-api-skill' RETURNING id`,
    [task.id, deps.skillClaimOwner ?? deps.claimOwner ?? fullTask.claimed_by, deps.skillClaimStamp ?? fullTask.claimed_at]);
    return { outcome:'return', result:{ dispatched:false, reason:'agent_skill_dispatch_lifecycle_unsupported',
      task_id:task.id, parked:parked.rows.length === 1 } };
  }
  // 旧run不能仅因重新排队便以新原生会话重发；保留原身份供独立收尾核对。
  if(fullTask.executor_kind==='openclaw-agent'&&fullTask.payload?.run_id){
    await pool.query(`UPDATE tasks SET status='blocked',blocked_reason='native_agent_legacy_run_requires_review',blocked_at=NOW(),blocked_until=NULL,claimed_by=NULL,claimed_at=NULL WHERE id=$1 AND status='queued'`,[task.id]);
    return {outcome:'return',result:{dispatched:false,reason:'native_agent_legacy_run_requires_review',task_id:task.id}};
  }
  const decision=await routeQiumiTask(fullTask,{pool,env:{...(deps.env??process.env),nativeAgent:true}});
  await persistDecision(pool,fullTask,decision);
  if(decision.outcome!=='agent')return {outcome:'return',result:{dispatched:false,reason:decision.reason??'qiumi_route_failed',task_id:task.id}};
  const payload={...(fullTask.payload??{}),...decision.payloadPatch};
  const serial=routeSerialOf(payload);
  if(serial&&await findSameSerialBusy(pool,task.id,serial)){
    await release();(deps.holSkipIds??[]).push(task.id);return {outcome:'skip'};
  }
  const sick=await qiumiRouteHealthGate(fullTask,serial,{pool,payload,tag:'dispatch-native-qiumi'});
  if(sick.blocked){await release();(deps.resourceSkipIds??[]).push(task.id);return {outcome:'skip',resource:true};}
  return {outcome:'proceed'};
}

/**
 * Dispatch the next queued task for execution.
 * Checks concurrency limit, executor availability, and dependencies.
 *
 * @param {string[]} goalIds - Goal IDs to scope the dispatch
 * @returns {Object} - Dispatch result with actions taken
 */
export async function dispatchNextTask(goalIds, options = {}) {
  const admission = beginBrainLaunch();
  if (!admission) {
    await recordDispatchResult(pool, false, 'draining');
    return { dispatched: false, reason: 'draining', actions: [] };
  }
  try { return await dispatchAdmittedTask(goalIds, { ...options, drainAdmission: admission }); }
  finally { finishBrainLaunch(admission); }
}

async function dispatchAdmittedTask(goalIds, options = {}) {
  const codeOnly = options.codeOnly === true;
  const nativeOnly = options.nativeOnly === true;
  let poolLimitedTaskTypes = null;
  const actions = [];
  let llmCapacitySnapshot = null;

  // 0. Drain check — skip dispatch if draining (let in_progress tasks finish)
  if (isDraining()) {
    await recordDispatchResult(pool, false, 'draining');
    return {
      dispatched: false,
      reason: 'draining',
      detail: `Drain mode active since ${getDrainStartedAt()}`,
      actions
    };
  }

  if (!codeOnly) {
  // 0a-pre. Quota cooling check — 全局 quota 冷却期内跳过派发
  let _qcActive = false;
  try {
    _qcActive = isGlobalQuotaCooling();
  } catch (qcErr) {
    console.error('[tick] quota_cooling_check_error (non-fatal):', qcErr.message);
  }
  if (_qcActive) {
    const qcState = getQuotaCoolingState();
    tickLog(`[tick] quota cooling until: ${qcState.until}`);
    return { skipped: true, reason: 'quota_cooling' };
  }

  // 0a. Billing pause check — quota_exhausted 全局熔断
  const billingPause = getBillingPause();
  if (billingPause.active) {
    tickLog(`[tick] Billing pause active until ${billingPause.resetTime} (${billingPause.reason}), skipping dispatch`);
    await recordDispatchResult(pool, false, 'billing_pause');
    return {
      dispatched: false,
      reason: 'billing_pause',
      detail: `Billing pause active until ${billingPause.resetTime}`,
      actions
    };
  }

  } // AI quota / billing only; registered deterministic scripts use host capacity.

  // 0. Three-pool slot budget check (replaces flat MAX_SEATS - INTERACTIVE_RESERVE)
  let slotBudget = codeOnly ? null : await calculateSlotBudget();
  if (!codeOnly) {
  // 无可信资源时驱逐也不能恢复容量；保留运行中的任务，只拒绝新增派单。
  if (slotBudget.resourceAdmissionBlocked) {
    await recordDispatchResult(pool, false, 'resource_unavailable');
    return { dispatched: false, reason: 'resource_unavailable', budget: slotBudget, actions };
  }
  if (!nativeOnly) {
    try {
      const taskId = await recoverPausedManagedCodingTask(pool, slotBudget, getCurrentResponseLevel(), goalIds);
      if (taskId) actions.push({ action: 'managed_coding_capacity_recovered', task_id: taskId });
    } catch (error) {
      console.warn(`[dispatch] 受管编码暂停恢复检查失败: ${error.message}`);
    }
  }
  // 通用池满时，只查有独立容量准入的任务。普通任务仍使用通用池。
  if (!slotBudget.dispatchAllowed && !nativeOnly) {
    // Eviction: if a high-priority task is waiting, try to evict a low-priority one
    try {
      // Peek at the next queued task to check its priority
      const peekResult = await pool.query(`
        SELECT priority FROM tasks WHERE status = 'queued'
        ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 9 END, created_at ASC
        LIMIT 1
      `);
      const nextPriority = peekResult.rows[0]?.priority;
      if (nextPriority === 'P0' || nextPriority === 'P1') {
        const { findEvictionCandidate, requeueEvictedTask } = await import('./eviction.js');
        const candidate = await findEvictionCandidate(nextPriority);
        if (candidate) {
          tickLog(`[tick] Eviction: ${nextPriority} task waiting, evicting ${candidate.priority} task=${candidate.taskId} (score=${candidate.score.toFixed(1)})`);
          const evictKill = await killProcessTwoStage(candidate.taskId, candidate.pgid);
          if (evictKill.killed) {
            // Emergency cleanup for evicted task
            try {
              const { emergencyCleanup } = await import('./emergency-cleanup.js');
              if (candidate.slot) emergencyCleanup(candidate.taskId, candidate.slot);
            } catch { /* non-fatal */ }
            await requeueEvictedTask(candidate.taskId, candidate.priority, `evicted_for_${nextPriority}`);
            const { cleanupMetrics } = await import('./watchdog.js');
            cleanupMetrics(candidate.taskId);
            actions.push({ action: 'eviction', evicted_task: candidate.taskId, evicted_priority: candidate.priority, for_priority: nextPriority });
            // Don't return - fall through to re-check budget and continue dispatch
          }
        }
      }
    } catch (evictionErr) {
      console.error(`[tick] Eviction error (non-fatal): ${evictionErr.message}`);
    }

    // Re-check budget after potential eviction
    slotBudget = await calculateSlotBudget();
    if (!slotBudget.dispatchAllowed) {
      const eligibleTypes = [...OPENCLAW_PASSTHROUGH_TASK_TYPES];
      if (slotBudget.user.mode !== 'team' && slotBudget.managedCoding?.available) eligibleTypes.push('codex_dev');
      try {
        const poolProbe = await selectNextDispatchableTask(goalIds, [], {
          priorityFilter: null, onlyTaskTypes: eligibleTypes, includeCommanderVerification: true, includeCodingInvestigations: true,
        });
        if (poolProbe) {
          tickLog(`[tick] 通用池已满，任务 ${poolProbe.id} 由独立执行容量准入`);
          poolLimitedTaskTypes = eligibleTypes;
        }
      } catch (probeErr) {
        console.warn(`[tick] 独立任务池候选读取失败: ${probeErr.message}`);
      }
      if (!poolLimitedTaskTypes) {
        const slotReason = slotBudget.user.mode === 'team' ? 'user_team_mode' :
                           slotBudget.taskPool.budget === 0 ? 'pool_exhausted' : 'pool_c_full';
        tickLog(`[tick] dispatch 停止: ${slotReason}（slot budget 不足，本 tick 不派发）`);
        await recordDispatchResult(pool, false, slotReason);
        return {
          dispatched: false,
          reason: slotReason,
          budget: slotBudget,
          actions,
        };
      }
    }
  }

  } // AI slots; codeOnly uses existing independent script-host concurrency.

  // 3. Select next task (with dependency check + pre-flight validation)
  //    If pre-flight fails, skip that task and try the next candidate (max 5 retries).
  //    HOL fix: non-P0 codex tasks blocked by full pool → release claim, skip, try next.
  //    HOL fix (issue 0014cd42): no_executor（bridge 不可用）也跳过该候选试下一个，
  //    Max MAX_SKIP_HEAD_FOR_BLOCKED HOL skips before giving up.
  const MAX_PRE_FLIGHT_RETRIES = 5;
  const MAX_SKIP_HEAD_FOR_BLOCKED = 10;
  // 资源健康闸挡单单独计数（任务 5bf2512a 审查修复）：手机/账号掉线可能持续几天，
  // 占 HOL 名额会让队首 10 张同资源积压单每 tick 把整个派发器卡死；单独一个大上限只防一轮查太多次。
  const MAX_RESOURCE_SKIPS = 100;
  const preFlightFailedIds = [];
  const holSkipIds = [];        // IDs skipped due to HOL blocking (codex pool full, non-P0)
  const noExecutorSkipIds = []; // IDs skipped due to executor/bridge unavailable (0014cd42)
  const breakerSkipIds = [];    // IDs skipped because cecelia-run circuit is OPEN (bridge-dependent only)
  const duplicateSkipIds = []; // IDs skipped due to duplicate-title sibling already queued/in_progress
  const resourceSkipIds = [];  // IDs skipped because a referenced resource is offline/restricted（不计入 HOL 上限）
  let nextTask = null;
  let scopedFleet;
  let investigation;
  let claimStamp = null;

  const resourceSkipCapped = async () => {
    if (resourceSkipIds.length < MAX_RESOURCE_SKIPS) return null;
    tickLog(`[dispatch] resource skip cap reached (${MAX_RESOURCE_SKIPS}), giving up this tick`);
    await recordDispatchResult(pool, false, 'resource_skip_cap_exceeded');
    return { dispatched: false, reason: 'resource_skip_cap_exceeded', resource_skipped: resourceSkipIds.length, actions };
  };

  const { preFlightCheck, alertOnPreFlightFail } = await import('./pre-flight-check.js');
  const claimerId = process.env.BRAIN_RUNNER_ID || `brain-tick-${process.pid}`;

  // C1 fix (fabf6bd6): claim 成功后到 triggerCeceliaRun 判定之间任何未预期异常都会让 task 永久卡在
  // claimed_by 已设 + status=in_progress（graph 从未真正 invoke）。统一兜底释放 claim + 标 failed，
  // 先收口当前 claim 与任务终态，避免上层捕获异常后留下运行中任务。
  let execResult, toonflowClaim, toonflowDispatchSnapshot, workerDispatchEntered;
  const postClaimException = async (err) => {
    console.error(`[dispatch] unexpected exception after claim, task=${nextTask?.id}: ${err.message}`);
    if (nextTask?.id) {
      try {
        if (toonflowClaim) {
          if (!workerDispatchEntered && await restoreUnstartedToonflowTask(pool, toonflowDispatchSnapshot, toonflowClaim)) {
            await releaseDeviceLockIfHeld(nextTask);
          }
        } else {
          // 单语句快照中的 xmin 在等行锁后仍是旧值，可拦住刚提交的原生预约。
          // 终态与放锁共用事务，新认领不能在两步之间继承锁。
          await transaction(pool, async db => {
            const failed = await finalizeTask(db, nextTask.id, 'failed', {
              onlyIfStatus: ['queued', 'in_progress'],
              where: {
                sql: `claimed_by = $1 AND claimed_at = $2::timestamptz
                  AND xmin = (SELECT observed.xmin FROM tasks observed WHERE observed.id = $3)
                  AND NOT ${nativeAgentOwnerSql('tasks.id')}`,
                params: [claimerId, claimStamp, nextTask.id],
              },
              set: { error_message: String(err.message || 'dispatch_exception').slice(0, 500) },
            });
            if (failed.rowCount === 1 && nextTask.payload?.device_serial) {
              await releaseDeviceLocksHeldBy(nextTask.id, db);
            }
          });
        }
      } catch (cleanupErr) {
        console.error(`[dispatch] claim-leak cleanup failed (task=${nextTask.id}): ${cleanupErr.message}`);
      }
    }
    await recordDispatchResult(pool, false, 'dispatch_exception', undefined, nextTask?.id || null);
    return { dispatched: false, reason: 'dispatch_exception', task_id: nextTask?.id, error: err.message, actions };
  };

  // Claude 无头通道退役（任务 76a160b3）：执行时才知道落到 claude 路径，triggerCeceliaRun 返回
  // claude_channel_retired 后同样记入 noExecutorSkipIds，回到这里换下一个候选。
  candidateLoop: for (;;) {
  // HOL fix (0014cd42)：外层循环把「claim 之后的 executor 可用性检查」纳入候选重选——
  // no_executor 时 revert + 记入 noExecutorSkipIds，回来选下一个候选，而不是整个 tick 直接放弃。
  dispatchLoop: for (;;) {
  nextTask = null;
  for (let attempt = 0; attempt <= MAX_PRE_FLIGHT_RETRIES; attempt++) {
    const skipIds = [...preFlightFailedIds, ...holSkipIds, ...noExecutorSkipIds, ...breakerSkipIds, ...duplicateSkipIds, ...resourceSkipIds];
    let candidate = await selectNextDispatchableTask(goalIds, skipIds, {
      priorityFilter: null,
      ...(codeOnly ? {codeOnly:true} : {}),
      ...(nativeOnly ? { onlyTaskTypes: ['qiumi_task'], includeCodingInvestigations: true } : {}),
      ...(poolLimitedTaskTypes ? { onlyTaskTypes: poolLimitedTaskTypes, includeCommanderVerification: true, includeCodingInvestigations: true } : {}),
    });
    if (!candidate) {
      if (breakerSkipIds.length > 0 && noExecutorSkipIds.length === 0) {
        tickLog(`[tick] circuit_breaker_open: 已跳过 ${breakerSkipIds.length} 个依赖 bridge 的候选后队列耗尽，本 tick 放弃派发`);
        return { dispatched: false, reason: 'circuit_breaker_open', circuit_skipped: breakerSkipIds.length, actions };
      }
      if (noExecutorSkipIds.length > 0) {
        // 全部剩余候选都因 executor 不可用被跳过 → 最终结论仍是 no_executor（与修复前一致）
        tickLog(`[tick] no_executor: 已跳过 ${noExecutorSkipIds.length} 个候选后队列耗尽，本 tick 放弃派发`);
        return { dispatched: false, reason: 'no_executor', no_executor_skipped: noExecutorSkipIds.length, actions };
      }
      return { dispatched: false, reason: 'no_dispatchable_task', actions };
    }

    // 普通 Cortex 根因分析保持优先；已退役规划类型仍须停放。
    if (candidate.payload && candidate.payload.requires_cortex === true && !LAYER_RETIRED_TASK_TYPES.includes(candidate.task_type) && !isRetiredDecompositionReview(candidate)) {
      return await processCortexTask(candidate, actions);
    }

    // 对仍未认领且 payload 未变化的旧任务做 CAS 停放；不碰在途任务与设备锁。
    if (isRetiredDecomposition(candidate)) {
      const didPark = await parkRetiredDecomposition(pool, candidate);
      if (didPark) {
        try {
          await emit('task:blocked', 'dispatcher', {
            task_id: candidate.id, task_title: candidate.title,
            reason: RETIRED_DECOMPOSITION,
            detail: { message: '旧任务拆解已退役，不会启动执行体' }, blocked_until: null,
          });
        } catch (error) {
          console.error(`[dispatch] retired decomposition event failed: ${error.message}`);
        }
      }
      await recordDispatchResult(pool, false, RETIRED_DECOMPOSITION, undefined, candidate.id);
      return { dispatched: false, reason: RETIRED_DECOMPOSITION, task_id: candidate.id, parked: didPark, actions };
    }

    // Target machine admission remains fail closed, independent of unrelated AI fleet slots.
    if (codeOnly) {
      let host;
      try { host = validateScriptPayload(candidate.payload).host; } catch {
        resourceSkipIds.push(candidate.id);
        continue;
      }
      const target = getFleetStatus().find(machine => machine.id === host);
      if (!target?.online || !Number.isFinite(target.pressure) || target.pressure >= 0.9) {
        await recordDispatchResult(pool, false, 'script_host_resource_unavailable', undefined, candidate.id);
        await recordTaskEventSafe(pool, candidate.id, 'script_host_resource_wait', {host,reason:target?.admission_reason ?? (target?.online?'host_pressure':'host_health_unavailable'),pressure:target?.pressure??null,observed_at:target?.observed_at??null});
        resourceSkipIds.push(candidate.id);
        const capped = await resourceSkipCapped();
        if (capped) return capped;
        attempt--;
        continue;
      }
    }

    // 3b. Pre-flight Check — validate task quality before dispatch
    const checkResult = await preFlightCheck(candidate);
    if (!checkResult.passed) {
      const currentStrikes = (candidate.metadata?.pre_flight_fail_count ?? 0);
      const newStrikes = currentStrikes + 1;
      const blocked = newStrikes >= 3;
      const metadata = { pre_flight_fail_count: newStrikes, pre_flight_issues: checkResult.issues };
      if (!blocked) {
        metadata.pre_flight_failed = true;
        metadata.pre_flight_suggestions = checkResult.suggestions;
        metadata.failed_at = new Date().toISOString();
      }
      const args = [candidate.id, JSON.stringify(metadata), candidate.task_version];
      if (blocked) {
        args.push(JSON.stringify({ issues: checkResult.issues, suggestions: checkResult.suggestions, strikes: newStrikes }));
      }
      const changed = await pool.query(
        `UPDATE tasks SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
          ${blocked ? ", status = 'blocked', blocked_reason = 'pre_flight_rejected', blocked_at = NOW(), blocked_detail = $4::jsonb" : ''}
         WHERE id = $1 AND xmin::text = $3 AND status = 'queued' AND claimed_by IS NULL
           AND NOT ${nativeAgentOwnerSql('tasks.id')}`, args,
      );
      if (changed.rowCount !== 1) {
        return { dispatched: false, reason: 'candidate_changed', task_id: candidate.id, actions };
      }
      console.warn(`[dispatch] Pre-flight check failed for task ${candidate.id} (strike ${newStrikes}/3):`, checkResult.issues);
      await alertOnPreFlightFail(pool, candidate, blocked ? { ...checkResult, strikes: newStrikes, blocked: true } : checkResult);
      await recordDispatchResult(pool, false, 'pre_flight_check_failed');
      preFlightFailedIds.push(candidate.id);
      continue;
    }

    // 3a'. 派发前语义查重（P1 6fc3bfe8 刀1）：同 task_type 时间窗口内标题高度相似的
    //      sibling 已 queued/in_progress → 大概率是同一件事被独立创建了两个 task 行，
    //      跳过本候选，让已在办的那个继续走，避免重复派发出两个几乎相同的 PR。
    const duplicateSibling = await _internals_findDuplicateTaskSibling(candidate);
    if (duplicateSibling) {
      const duplicateReason = duplicateSibling.duplicate_reason ?? 'duplicate_task_title_match';
      tickLog(`[dispatch] task ${candidate.id} 与 sibling ${duplicateSibling.id} 判定重复，reason=${duplicateReason}，跳过: ${candidate.title}`);
      await recordDispatchResult(pool, false, duplicateReason);
      duplicateSkipIds.push(candidate.id);
      // 与下方 HOL skip（line ~602 "HOL skip does not count against pre-flight attempt limit"）
      // 同类语义：候选本身没问题，只是暂不该选它，换下一个——不应消耗 pre-flight attempt
      // 预算，否则排在重复候选后面的合法候选可能被 all_candidates_failed_pre_flight 误判放弃。
      // 但和 HOL/no-executor 一样需要硬上限：异常场景下（如批量重复创建）单 tick 内
      // 判重命中可能连续很多个，每个都要多一次 DB round-trip，无上限会拖长单 tick 耗时。
      if (duplicateSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
        tickLog(`[dispatch] duplicate skip cap reached (${MAX_SKIP_HEAD_FOR_BLOCKED}), giving up this tick`);
        await recordDispatchResult(pool, false, 'duplicate_skip_cap_exceeded');
        return { dispatched: false, reason: 'duplicate_skip_cap_exceeded', duplicate_skipped: duplicateSkipIds.length, actions };
      }
      attempt--;
      continue;
    }

    const toonflow = isQueuedToonflowCandidate(candidate);
    const workspace = isQueuedWorkspaceCandidate(candidate);
    if (toonflow || workspace) {
      const prepare = toonflow ? prepareQueuedToonflowCandidate : prepareQueuedWorkspaceCandidate;
      const prepared = await prepare(pool, candidate);
      if (!prepared.payload) {
        await recordDispatchResult(pool, false, prepared.reason, undefined, candidate.id);
        resourceSkipIds.push(candidate.id);
        const capped = await resourceSkipCapped();
        if (capped) return capped;
        attempt--;
        continue;
      }
      candidate = { ...candidate, payload: prepared.payload };
    }

    // 3c'. C1 Atomic claim: 确保没被其他 runner（如外部 autonomous agent）抢先 claim
    //      放在 pre-flight / initiative lock 之后、mark in_progress 之前，
    //      原生预约在同一事务中写 TaskRun 和任务行；等行锁时变更的 xmin 也让本次认领失效。
    const claimResult = await pool.query(
      `UPDATE tasks SET claimed_by = $1, claimed_at = NOW()
       WHERE id = $2 AND claimed_by IS NULL AND status = 'queued'${toonflow || workspace ? ' AND payload IS NOT DISTINCT FROM $3::jsonb' : ''}
         AND xmin = (SELECT observed.xmin FROM tasks observed WHERE observed.id = $2)
         AND NOT ${nativeAgentOwnerSql('tasks.id')}
       RETURNING id, claimed_at::text AS claim_stamp`,
      [claimerId, candidate.id, ...(toonflow || workspace ? [candidate.payload] : [])]
    );
    if (claimResult.rows.length === 0) {
      tickLog(`[dispatch] task ${candidate.id} already claimed by another runner, skipping`);
      await recordDispatchResult(pool, false, 'already_claimed');
      return { dispatched: false, reason: 'already_claimed', task_id: candidate.id, actions };
    }
    claimStamp = claimResult.rows[0].claim_stamp ?? null;

    // 3c''. S2 锚点执法闸（MJ5 刀2）：新任务点火前校验 payload.anchor
    // 缺锚 → terminal failed（reason=missing_anchor），与 invalid_gear 同级处理形态。
    // 豁免：系统例行 task_type / 特殊 action / 存量任务（刀2上线前创建）。
    const anchorResult = checkAnchor(candidate);
    if (anchorResult.blocked) {
      tickLog(`[dispatch] task ${candidate.id} missing_anchor → terminal failed`);
      try {
        await finalizeTask(pool, candidate.id, 'failed', {
          set: { completed_at: 'now', error_message: anchorResult.detail },
          mergePayload: { failure_class: 'missing_anchor' },
        });
      } catch (anchorMarkErr) {
        console.error(`[dispatch] anchor mark failed (non-fatal): ${anchorMarkErr.message}`);
      }
      await recordDispatchResult(pool, false, 'missing_anchor', undefined, candidate.id);
      return { dispatched: false, reason: 'missing_anchor', task_id: candidate.id, actions };
    }

    // 3c'''-pre. 资源健康闸（任务 5bf2512a，决策 de6dff5d 第 5 步）：任务引用的账号/手机/仓库物件
    //        offline / restricted → 放 claim、保持 queued、本轮让位（资源恢复后自然放行）。
    //        闸自身 fail-safe：出错只记日志放行；放 claim 失败也只记日志，按让位继续。
    const healthGate = await resourceHealthGate(candidate, { pool, tag: 'dispatch' });
    if (healthGate.blocked) {
      tickLog(`[dispatch] 资源不健康 ${healthGate.summary}，task ${candidate.id} 本轮不派（不占 HOL 名额）`);
      try {
        await pool.query(`UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`, [candidate.id]);
      } catch (releaseErr) {
        console.error(`[dispatch] resource_unhealthy claim release failed (non-fatal, task=${candidate.id}): ${releaseErr.message}`);
      }
      await recordDispatchResult(pool, false, 'resource_unhealthy', undefined, candidate.id);
      resourceSkipIds.push(candidate.id);
      const capped = await resourceSkipCapped();
      if (capped) return capped;
      attempt--;
      continue;
    }

    // 3c'''. 秋米任务的专用路由出口（PR3，plan 补充四）：必须在这里——claim 已持有、
    //        任务仍 queued，persistDecision 的 `AND status='queued'` CAS 和并发闸
    //        count(in_progress) 都指着这个前提。放到标 in_progress 之后两者同时失效。
    if (candidate.task_type === 'qiumi_task') {
      const q = await dispatchQiumiTask(candidate, { actions, holSkipIds, resourceSkipIds, skillClaimOwner: claimerId, skillClaimStamp: claimStamp });
      if (q.outcome === 'return') return q.result;
      if (q.outcome === 'skip') {
        // 资源健康闸挡下：已进 resourceSkipIds，只看它自己的上限，不占 HOL 名额
        if (q.resource) {
          const capped = await resourceSkipCapped();
          if (capped) return capped;
        } else if (holSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
          // 闸满让位：claim 已放、已进 holSkipIds，cap 与 codex HOL 分支同一套
          tickLog(`[dispatch] HOL skip cap reached (${MAX_SKIP_HEAD_FOR_BLOCKED}), giving up`);
          await recordDispatchResult(pool, false, 'hol_skip_cap_exceeded');
          return { dispatched: false, reason: 'hol_skip_cap_exceeded', hol_skipped: holSkipIds.length, actions };
        }
        attempt--; // 让位不消耗 pre-flight attempt 预算
        continue;
      }
      // 直接交给主流程标 in_progress → 读全行（拿到刚写进去的 model/run_id）→ triggerCeceliaRun
      nextTask = candidate;
      break;
    }

    // 3c''''. executor=script 的专用出口（棒 3）：同样必须在 claim 之后、标 in_progress 之前——
    //         违规 payload 直接终态 failed（不重试）、并发槽 count(in_progress) 都指着任务仍 queued 这个前提。
    if (isScriptSurface(candidate.task_type)) {
      const sr = await dispatchScriptTask(candidate, { pool, actions, holSkipIds });
      if (sr.outcome === 'return') {
        await recordDispatchResult(pool, false, sr.result?.reason ?? 'script_return', undefined, candidate.id);
        return sr.result;
      }
      if (sr.outcome === 'skip') {
        if (holSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
          tickLog(`[dispatch] HOL skip cap reached (${MAX_SKIP_HEAD_FOR_BLOCKED}), giving up`);
          await recordDispatchResult(pool, false, 'hol_skip_cap_exceeded');
          return { dispatched: false, reason: 'hol_skip_cap_exceeded', hol_skipped: holSkipIds.length, actions };
        }
        attempt--; // 让位不消耗 pre-flight attempt 预算
        continue;
      }
      nextTask = candidate;
      break;
    }

    // 3d. Codex Pool D: check concurrent limit for Codex-native task types.
    //     HOL fix: non-P0 codex tasks blocked by full pool → release claim, skip, try next.
    //     P0 tasks stop the loop immediately (high-priority signal must not be bypassed).
    const budgetState = slotBudget?.budgetState?.state || 'abundant';
    if (!llmCapacitySnapshot && (candidate.task_type === 'dev')) {
      try {
        llmCapacitySnapshot = await getLlmCapacitySnapshot();
      } catch (err) {
        console.warn(`[dispatch] llm capacity snapshot failed (non-fatal): ${err.message}`);
      }
    }
    const guidedCandidate = applyDispatchAllocationGuide(candidate, { budgetState, llmCapacity: llmCapacitySnapshot }).task;
    const isCodexNativeTask = candidate.task_type === 'codex_qa'
      || candidate.task_type === 'codex_dev'
      || candidate.task_type === 'codex_test_gen'
      || guidedCandidate?.payload?.executor === 'codex';
    if (isCodexNativeTask) {
      const codexSlots = candidate.task_type === 'codex_dev'
        ? slotBudget?.managedCoding ?? slotBudget?.codex : slotBudget?.codex;
      if (codexSlots && !codexSlots.available) {
        if (candidate.priority === 'P0') {
          // P0 blocked: stop immediately — do not bypass P0 HOL signal
          tickLog(`[dispatch] Codex pool full (${codexSlots.running}/${codexSlots.max}), P0 codex task ${candidate.id} stops dispatch`);
          await pool.query(
            `UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`,
            [candidate.id]
          );
          await recordDispatchResult(pool, false, 'codex_pool_full', undefined, candidate.id);
          return { dispatched: false, reason: 'codex_pool_full', codex_running: codexSlots.running, codex_max: codexSlots.max, task_id: candidate.id, actions };
        }

        // Non-P0: HOL skip — release claim, add to holSkipIds, retry with next candidate
        tickLog(`[dispatch] HOL skip: codex pool full (${codexSlots.running}/${codexSlots.max}), skipping ${candidate.priority} codex task ${candidate.id} (skip ${holSkipIds.length + 1}/${MAX_SKIP_HEAD_FOR_BLOCKED})`);
        await pool.query(
          `UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`,
          [candidate.id]
        );
        holSkipIds.push(candidate.id);

        if (holSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
          tickLog(`[dispatch] HOL skip cap reached (${MAX_SKIP_HEAD_FOR_BLOCKED}), giving up`);
          await recordDispatchResult(pool, false, 'hol_skip_cap_exceeded');
          return { dispatched: false, reason: 'hol_skip_cap_exceeded', hol_skipped: holSkipIds.length, actions };
        }
        // HOL skip does not count against pre-flight attempt limit
        attempt--;
        continue;
      }
    }

    // 3e. 设备锁（G5 横切件，task 104ab89f）：payload.device_serial 存在时派前必抢。
    //     必须在原子 claim 之后（claim 前抢会踩 pre-flight/HOL 等 8+ 条拒绝路径泄漏锁）。
    const deviceSerial = guidedCandidate?.payload?.device_serial;
    if (deviceSerial) {
      let lockResult;
      try {
        lockResult = await acquireDeviceLock(candidate.id, deviceSerial, guidedCandidate?.payload?.device_ttl_minutes);
      } catch (lockErr) {
        console.error(`[dispatch] device lock acquire error (task=${candidate.id}): ${lockErr.message}`);
        lockResult = { result: 'locked', holder: { locked_by: 'acquire_error' } }; // fail-closed：报错按被占跳过
      }
      if (lockResult.result === 'unknown_device') {
        tickLog(`[dispatch] task ${candidate.id} device_serial=${deviceSerial} 未注册 → terminal failed`);
        // 候选循环不在 postClaimException 覆盖范围：terminal UPDATE 必须自带 try/catch，
        // 抛错=claim 泄漏该任务永远起不来（照 anchor 闸分支形状）。
        try {
          await finalizeTask(pool, candidate.id, 'failed', {
            set: { completed_at: 'now', error_message: `device_serial "${deviceSerial}" not registered in device_locks — register via POST /api/brain/device-locks/register` },
            mergePayload: { failure_class: 'unknown_device' },
          });
        } catch (markErr) {
          // 终态标记失败 → 降级为释放 claim、按 skip 继续（此分支锁未抢到，无锁可放）
          console.error(`[dispatch] unknown_device terminal mark failed (task=${candidate.id}): ${markErr.message}`);
          try {
            await pool.query(`UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`, [candidate.id]);
          } catch (releaseErr) {
            console.error(`[dispatch] claim release failed (non-fatal, task=${candidate.id}): ${releaseErr.message}`);
          }
        }
        await recordDispatchResult(pool, false, 'unknown_device', undefined, candidate.id);
        holSkipIds.push(candidate.id);
        if (holSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
          await recordDispatchResult(pool, false, 'hol_skip_cap_exceeded');
          return { dispatched: false, reason: 'hol_skip_cap_exceeded', hol_skipped: holSkipIds.length, actions };
        }
        attempt--;
        continue;
      }
      if (lockResult.result === 'locked') {
        tickLog(`[dispatch] HOL skip: device ${deviceSerial} locked by ${lockResult.holder?.locked_by}, skipping task ${candidate.id}`);
        await pool.query(`UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`, [candidate.id]);
        holSkipIds.push(candidate.id);
        if (holSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
          await recordDispatchResult(pool, false, 'hol_skip_cap_exceeded');
          return { dispatched: false, reason: 'hol_skip_cap_exceeded', hol_skipped: holSkipIds.length, actions };
        }
        attempt--;
        continue;
      }
    }

    // Passed all checks — this is the task to dispatch
    nextTask = guidedCandidate;
    break;
  }

  if (!nextTask) {
    return { dispatched: false, reason: 'all_candidates_failed_pre_flight', skipped: preFlightFailedIds.length, actions };
  }

  toonflowClaim = isQueuedToonflowCandidate(nextTask) ? {
    claimer: claimerId, claimStamp, receiptId: nextTask.payload.routing_receipt_id, baseSha: nextTask.payload.base_sha,
  } : null;
  toonflowDispatchSnapshot = nextTask;
  workerDispatchEntered = false;
  // 4. Update task status to in_progress + 5. executor 可用性检查
  //    （claim 已持有，任何未预期异常走 postClaimException 兜底）
  try {
  const transition = { task_id: nextTask.id, status: 'in_progress' };
  let updateResult;
  try {
    updateResult = toonflowClaim ? await updateTask(transition, { toonflowDispatchClaim: toonflowClaim })
      : await updateTask(transition);
  } catch (error) {
    if (!toonflowClaim) throw error;
    updateResult = { success: false, error: error.message };
  }

  if (!updateResult.success) {
    if (toonflowClaim) {
      try {
        const release = await pool.query(
          `UPDATE tasks SET claimed_by = NULL, claimed_at = NULL
           WHERE id = $1 AND status = 'queued' AND claimed_by = $2 AND claimed_at = $3::timestamptz`,
          [nextTask.id, claimerId, claimStamp],
        );
        if (release.rowCount === 1) await releaseDeviceLockIfHeld(nextTask);
      } catch (error) {
        console.error(`[dispatch] Toonflow claim release failed for ${nextTask.id}: ${error.message}`);
      }
    } else {
      await pool.query('UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1', [nextTask.id]);
      await releaseDeviceLockIfHeld(nextTask);
    }
    return { dispatched: false, reason: 'update_failed', task_id: nextTask.id, actions };
  }

  actions.push({
    action: 'update-task',
    task_id: nextTask.id,
    title: nextTask.title,
    status: 'in_progress'
  });

  // 5. Check executor availability and trigger
  scopedFleet = requestsScopedFleetCoding(nextTask);
  investigation = nextTask.task_type === 'research' && nextTask.coding_investigation_selected === true;
  const needsBridgeCheck = !investigation && !scopedFleet && !toonflowClaim && !isOpenclawSurface(nextTask)
    && !isScriptSurface(nextTask.task_type);

  // 注意：此检查在 atomic claim 和 mark in_progress 之后，
  //       所以拦截时必须回滚 task 状态和 claim。
  if (needsBridgeCheck && !isAllowed('cecelia-run')) {
    await updateTask({ task_id: nextTask.id, status: 'queued' });
    await pool.query('UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1', [nextTask.id]);
    await releaseDeviceLockIfHeld(nextTask);
    await recordDispatchResult(pool, false, 'circuit_breaker_open', undefined, nextTask.id);
    // 与下面 no_executor 同一条 HOL 规矩：熔断只拦依赖 bridge 的这一条，跳过它继续选下一候选。
    // 原来直接 return：P1 的 bridge 任务每轮占着队头被弹回，排在后面不依赖 bridge 的
    breakerSkipIds.push(nextTask.id);
    if (breakerSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
      tickLog(`[tick] circuit_breaker_open: 跳过数达上限 (${MAX_SKIP_HEAD_FOR_BLOCKED})，本 tick 放弃派发`);
      return { dispatched: false, reason: 'circuit_breaker_open', circuit_skipped: breakerSkipIds.length, actions };
    }
    tickLog(`[tick] circuit_breaker_open: task=${String(nextTask.id).slice(0, 8)} 依赖 bridge，跳过，试下一候选`);
    continue dispatchLoop;
  }

  // 按候选任务判定：经桥接拉起 claude 的路径已退役（任务 76a160b3）→ no_executor 跳过
  let ceceliaAvailable = { available: true };
  if (scopedFleet) {
    const available = await hasScopedManagedCodingAuthority(pool, nextTask).catch(error => {
      console.warn(`[dispatch] 无法核验 Fleet 编程授权 task=${nextTask.id}: ${error.message}`);
      return false;
    });
    ceceliaAvailable = { available, error: 'managed_coding_authority_unavailable' };
  } else if (needsBridgeCheck) {
    ceceliaAvailable = await checkCeceliaRunAvailable(nextTask);
  }
  if (!ceceliaAvailable.available) {
    // Revert task to queued so it can be retried next tick
    await updateTask({ task_id: nextTask.id, status: 'queued' });
    // C1: 释放 claim，否则下次 tick 会被误判为"已被 claim"永远起不来
    await pool.query(
      `UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`,
      [nextTask.id]
    );
    await releaseDeviceLockIfHeld(nextTask);
    const warning = scopedFleet ? 'Fleet 编程授权不可用，任务已回队' : 'cecelia-run not available, task reverted to queued';
    await logTickDecision(
      'tick', warning,
      { action: 'no-executor', task_id: nextTask.id, reason: ceceliaAvailable.error },
      { success: false, warning }
    );
    await recordDispatchResult(pool, false, 'no_executor', undefined, nextTask.id);

    // HOL fix (0014cd42)：不再整个 tick 直接 return 放弃——把该候选记入跳过列表，
    noExecutorSkipIds.push(nextTask.id);
    if (noExecutorSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
      tickLog(`[tick] no_executor: 跳过数达上限 (${MAX_SKIP_HEAD_FOR_BLOCKED})，本 tick 放弃派发`);
      return { dispatched: false, reason: 'no_executor', task_id: nextTask.id, no_executor_skipped: noExecutorSkipIds.length, actions };
    }
    tickLog(`[tick] no_executor: task=${String(nextTask.id).slice(0, 8)} (${ceceliaAvailable.error || 'executor unavailable'}) 跳过，试下一候选`);
    continue dispatchLoop;
  }
  } catch (err) {
    return await postClaimException(err);
  }

  // 通过全部 executor 检查 → 跳出外层循环，派发 nextTask
  break;
  } // dispatchLoop

  // 6. 真正派发（claim 已持有；任何未预期异常仍走 postClaimException 兜底）
  try {
  const fullTaskResult = await pool.query('SELECT * FROM tasks WHERE id = $1', [nextTask.id]);
  if (fullTaskResult.rows.length === 0) {
    await recordDispatchResult(pool, false, 'task_not_found', undefined, nextTask.id);
    return { dispatched: false, reason: 'task_not_found', task_id: nextTask.id, actions };
  }

  let taskToDispatch = fullTaskResult.rows[0];
  if (scopedFleet && (!requestsScopedFleetCoding(taskToDispatch)
    || taskToDispatch.payload.routing_receipt_id !== nextTask.payload.routing_receipt_id
    || taskToDispatch.payload.base_repo !== nextTask.payload.base_repo)) throw Error('route_violation');
  if (toonflowClaim) toonflowDispatchSnapshot = taskToDispatch;
  try {
    const budgetState = slotBudget?.budgetState?.state || 'abundant';
    if (!llmCapacitySnapshot && (taskToDispatch.task_type === 'dev')) {
      try {
        llmCapacitySnapshot = await getLlmCapacitySnapshot();
      } catch (err) {
        console.warn(`[dispatch] llm capacity snapshot failed (non-fatal): ${err.message}`);
      }
    }
    const guided = applyDispatchAllocationGuide(taskToDispatch, { budgetState, llmCapacity: llmCapacitySnapshot });
    taskToDispatch = guided.task;
    if (guided.changed && guided.payloadPatch) {
      if (guided.payloadPatch.executor === 'codex') {
        // 顶层 provider 与 payload.executor 同步写（PR#4155 保护：尚不能排除存量读方）
        taskToDispatch = { ...taskToDispatch, provider: 'codex' };
        tickLog(`[dispatch] allocation_guide task=${taskToDispatch.id} type=${taskToDispatch.task_type} budget_state=${budgetState} → executor=codex`);
      } else if (guided.payloadPatch.executor === 'grok') {
        taskToDispatch = { ...taskToDispatch, provider: 'grok' };
        tickLog(`[dispatch] allocation_guide task=${taskToDispatch.id} type=${taskToDispatch.task_type} budget_state=${budgetState} → executor=grok`);
      }
      try {
        const persisted = await pool.query(
          `UPDATE tasks
             SET payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb,
                 updated_at = NOW()
           WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3 AND claimed_at = $4::timestamptz`,
          [taskToDispatch.id, JSON.stringify(guided.payloadPatch), claimerId, claimStamp]
        );
        if (guided.payloadPatch.executor === 'codex' && persisted.rowCount === 0) {
          throw new Error('Codex executor route was not persisted');
        }
      } catch (persistErr) {
        if (guided.payloadPatch.executor === 'codex') {
          console.error(`[dispatch] Codex route persist failed; refusing dispatch: ${persistErr.message}`);
          try {
            await pool.query(
              `UPDATE tasks SET status = 'queued', claimed_by = NULL, claimed_at = NULL, updated_at = NOW()
               WHERE id = $1 AND status = 'in_progress' AND claimed_by = $2 AND claimed_at = $3::timestamptz`,
              [taskToDispatch.id, claimerId, claimStamp],
            );
            // 锁只按 task id 标识，queued 后可能立即被同任务的新 claim 继承。
            // 不在这里按 task id 释放；同任务重试可重入，其他任务按 TTL 等待。
          } catch (cleanupErr) {
            console.error(`[dispatch] Codex route cleanup failed: ${cleanupErr.message}`);
          }
          try {
            await recordDispatchResult(pool, false, 'allocation_persist_failed', undefined, taskToDispatch.id);
          } catch (recordErr) {
            console.error(`[dispatch] Codex route failure recording failed: ${recordErr.message}`);
          }
          return { dispatched: false, reason: 'allocation_persist_failed', task_id: taskToDispatch.id, actions };
        }
        console.warn(`[dispatch] allocation guide payload persist failed (non-fatal): ${persistErr.message}`);
      }
    }
  } catch (err) {
    console.warn(`[dispatch] allocation guide failed: ${err.message}, proceeding with original executor`);
  }

  let receiptFailure;
  try {
    await enforceDispatchRoutingReceipt(taskToDispatch);
  } catch (error) {
    if (!toonflowClaim) throw error;
    receiptFailure = { success: false, reason: error.message, beforeWorker: true };
  }

  if (receiptFailure) {
    execResult = receiptFailure;
  } else {
    workerDispatchEntered = true;
    execResult = await triggerCeceliaRun(taskToDispatch, {
      drainAdmission: options.drainAdmission,
      ...(taskToDispatch.task_type==='research' && typeof nextTask.coding_investigation_selected==='boolean'
        ? {selectedInvestigation:investigation} : {}), ...(toonflowClaim ? { toonflowDispatchClaim: toonflowClaim } : {}),
    });
  }
  if (toonflowClaim && !execResult.success) {
    const reason = execResult.reason ?? 'toonflow_dispatch_unconfirmed';
    const rejectedRun = execResult.rejectedRunId ?? null;
    const safeToRestore = reason !== TOONFLOW_CLAIM_UNCONFIRMED && (execResult.beforeWorker === true
      || (execResult.admissionRejected === true && reason === 'draining') || rejectedRun !== null);
    if (safeToRestore && await restoreUnstartedToonflowTask(pool, taskToDispatch, toonflowClaim, rejectedRun)) {
      await releaseDeviceLockIfHeld(taskToDispatch);
    }
    await recordDispatchResult(pool, false, reason, undefined, nextTask.id);
    return { dispatched: false, reason, task_id: nextTask.id, actions };
  }

  if(taskToDispatch.task_type==='qiumi_task'||investigation){
    if(investigation && execResult.admissionRejected)await pool.query(
      "UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL,updated_at=NOW() WHERE id=$1 AND status='in_progress' AND claimed_by=$2 AND claimed_at=$3::timestamptz AND result->'native_agent' IS NULL",
      [nextTask.id,claimerId,claimStamp]);
    try{await recordDispatchResult(pool,execResult.success===true,execResult.reason??'native_agent_'+(execResult.status??'accepted'),undefined,nextTask.id);}
    catch(error){console.warn(`[dispatch] native observation stats unavailable: ${error.message}`);}
    return {dispatched:execResult.success===true,reason:execResult.reason??null,task_id:nextTask.id,run_id:execResult.runId??null,execution_unknown:execResult.dispatchUncertain===true,needs_review:execResult.needs_review===true,actions};
  }

  // 选中后 payload 可能并发变为旧拆解；不能当普通故障回队、三振或覆盖新认领。
  if (!execResult.success && execResult.reason === RETIRED_DECOMPOSITION) {
    let parked = false;
    try {
      parked = await parkClaimedRetiredDecomposition(pool, taskToDispatch, claimerId, claimStamp);
    } catch (error) {
      // 停放结果未知，保留当前认领供重查。
      console.error(`[dispatch] retired decomposition parking failed: ${error.message}`);
      return { dispatched: false, reason: RETIRED_DECOMPOSITION, task_id: nextTask.id, parked: false, stateUnknown: true, actions };
    }
    if (parked) {
      try {
        await emit('task:blocked', 'dispatcher', {
          task_id: nextTask.id, task_title: nextTask.title,
          reason: RETIRED_DECOMPOSITION,
          detail: { message: '旧任务拆解已退役，不会启动执行体' }, blocked_until: null,
        });
      } catch (error) {
        console.error(`[dispatch] retired decomposition event failed: ${error.message}`);
      }
    } else {
      // 仅释放仍属于本次的精确认领；不按 task id 放设备锁，避免误放新认领的锁。
      try {
        await pool.query(`UPDATE tasks SET status='queued', claimed_by=NULL, claimed_at=NULL, updated_at=NOW()
          WHERE id=$1 AND status='in_progress' AND claimed_by=$2 AND claimed_at=$3::timestamptz`,
        [nextTask.id, claimerId, claimStamp]);
      } catch (error) {
        console.error(`[dispatch] retired decomposition claim cleanup failed: ${error.message}`);
        return { dispatched: false, reason: RETIRED_DECOMPOSITION, task_id: nextTask.id, parked: false, stateUnknown: true, actions };
      }
    }
    try { await recordDispatchResult(pool, false, RETIRED_DECOMPOSITION, undefined, nextTask.id); }
    catch (error) { console.error(`[dispatch] retired decomposition stats failed: ${error.message}`); }
    return { dispatched: false, reason: RETIRED_DECOMPOSITION, task_id: nextTask.id, parked, actions };
  }

  if (!execResult.success && execResult.wait === true) {
    if(execResult.taskStateHandled!==true)await pool.query(`UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL,updated_at=NOW()
      WHERE id=$1 AND status='in_progress'`, [nextTask.id]);
    await releaseDeviceLockIfHeld(nextTask);
    await recordDispatchResult(pool,false,'wait:capacity',undefined,nextTask.id);
    return {dispatched:false,reason:'wait:capacity',task_id:nextTask.id,actions};
  }

  if (!execResult.success && isCommanderVerification(nextTask) && ['commander_verification_rejected','native_agent_verification_binding_required'].includes(execResult.reason) && execResult.taskTerminal === true) {
    await recordDispatchResult(pool, false, execResult.reason, undefined, nextTask.id);
    return { dispatched: false, reason: execResult.reason, task_id: nextTask.id, terminal: true, actions };
  }

  // 5a. Check if executor actually succeeded — revert to queued if not
  if (!execResult.success && execResult.reason === 'company_kr_analysis_superseded' && execResult.taskTerminal === true) {
    await recordDispatchResult(pool, false, 'company_kr_analysis_superseded', undefined, nextTask.id);
    return { dispatched: false, reason: 'company_kr_analysis_superseded', task_id: nextTask.id, terminal: true, actions };
  }
  if (!execResult.success && execResult.reason === 'script_payload_invalid' && execResult.taskTerminal === true) {
    // 执行体已把违规 payload 的任务终态 failed（不重试）：不许再被打回 queued，也不计熔断/autoblock。
    await recordDispatchResult(pool, false, 'script_payload_invalid', undefined, nextTask.id);
    return { dispatched: false, reason: 'script_payload_invalid', task_id: nextTask.id, terminal: true, actions };
  }

  if (!execResult.success && (execResult.reason === CLAUDE_CHANNEL_RETIRED_CODE || execResult.error === CLAUDE_CHANNEL_RETIRED_CODE)) {
    // Claude 无头通道已退役（任务 76a160b3）：不是执行故障，与 no_executor 同语义——
    // 回 queued、释放 claim，不写 failed_dispatch、不计熔断/autoblock，换下一个候选
    await updateTask({ task_id: nextTask.id, status: 'queued' });
    await pool.query(`UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`, [nextTask.id]);
    await releaseDeviceLockIfHeld(nextTask);
    await recordDispatchResult(pool, false, 'no_executor', undefined, nextTask.id);
    noExecutorSkipIds.push(nextTask.id);
    if (noExecutorSkipIds.length >= MAX_SKIP_HEAD_FOR_BLOCKED) {
      tickLog(`[tick] no_executor: 跳过数达上限 (${MAX_SKIP_HEAD_FOR_BLOCKED})，本 tick 放弃派发`);
      return { dispatched: false, reason: 'no_executor', task_id: nextTask.id, error: CLAUDE_CHANNEL_RETIRED_CODE, no_executor_skipped: noExecutorSkipIds.length, actions };
    }
    tickLog(`[tick] no_executor: task=${String(nextTask.id).slice(0, 8)} (${CLAUDE_CHANNEL_RETIRED_CODE}) 跳过，试下一候选`);
    continue candidateLoop;
  }

  if (!execResult.success) {
    console.warn(`[dispatch] triggerCeceliaRun failed for task ${nextTask.id}: ${execResult.error || execResult.reason}`);
    // 两个都认，避免停车信号漏判后被当成执行故障计入三振。
    const needsRebase = execResult.reason === 'needs_rebase' || execResult.reason_code === 'needs_rebase';
    // fail-closed 回执（task 94ee0ec4）：claim 后 spawn 失败必须留 task_events 行，
    // 杜绝零留痕（写失败仅告警不阻断，任务仍回 queued 可重试）。
    await recordTaskEventSafe(pool, nextTask.id, 'failed_dispatch', {
      reason: execResult.reason || 'executor_failed',
      reason_code: classifyDispatchReasonCode(execResult),
      error: String(execResult.error || '').slice(0, 300) || null,
      config_error: !!execResult.configError,
    });
    await updateTask({ task_id: nextTask.id, status: 'queued' });
    // fabf6bd6: 必须同时释放 claim，否则 status=queued 但 claimed_by 仍设，atomic claim
    // 的 `WHERE claimed_by IS NULL` 永远选不中这个 task，等于换了个状态的同款死锁。
    await pool.query(
      `UPDATE tasks SET claimed_by = NULL, claimed_at = NULL WHERE id = $1`,
      [nextTask.id]
    );
    await releaseDeviceLockIfHeld(nextTask);
    // configError 表示系统配置错误（如容器漏装 codex CLI），不属于运行时执行失败，
    // 不应累积 cecelia-run breaker（否则配置漂移会 trip breaker 阻断所有 dispatch）。
    // spawn_deduplicated 是 DB 级去重命中（良性防重入，跨进程/跨重启防双 spawn），
    // 不是执行故障，同样不应计入熔断（否则抖动期的正常去重会误停派全系统）。
    // CECELIA_LOCAL_EXECUTION_ENABLED=false 时的永久性配置态拒绝（非执行故障），
    // 同样不应计入熔断（否则连累其他任务类型也一起派不出去，决策 96054a8b）。
    if (needsRebase) {
      // 分支已有产出但 base_sha 落后地图：不是执行故障，直接停车等 rebase（任务 d9c405e2），不计熔断/autoblock。
      console.warn(`[dispatch] needs_rebase for task ${nextTask.id} — blocking without autoblock count`);
      // blockTask 不抛异常，失败（含 WHERE status IN(...) 不匹配）时返回 {success:false}：
      // 必须看返回值才知道有没有真停住，没停住任务仍在 queued，下个 tick 会原样重撞。
      let parked = false;
      try {
        const blocked = await blockTask(nextTask.id, {
          reason: 'needs_rebase',
          detail: {
            ...(execResult.detail && typeof execResult.detail === 'object' ? execResult.detail : {}),
            reason_code: 'needs_rebase',
            blocked_at_tick: new Date().toISOString(),
          },
        });
        parked = blocked?.success === true;
        if (!parked) {
          console.error(`[dispatch] blockTask(needs_rebase) did not park task ${nextTask.id}: ${blocked?.error || 'unknown'}`);
        }
      } catch (blockErr) {
        console.error(`[dispatch] blockTask(needs_rebase) failed for task ${nextTask.id}: ${blockErr.message}`);
      }
      try {
        if (parked) {
          await raise('P3', 'needs_rebase', `task ${nextTask.id} 分支已有产出但 base_sha 落后地图，需 rebase 后解锁`);
        } else {
          await raise('P2', 'needs_rebase_park_failed', `task ${nextTask.id} needs_rebase 停车失败，任务仍在队列会每 tick 重撞，需人工介入`);
        }
      } catch (raiseErr) {
        console.error(`[dispatch] raise failed for needs_rebase (task ${nextTask.id}): ${raiseErr.message}`);
      }
    } else if (nextTask.task_type==='qiumi_task') {
      console.warn('[dispatch] native task retains its explicit observation/review state');
    } else if (execResult.configError) {
      console.warn(`[dispatch] configError detected (reason=${execResult.reason}) — skipping cecelia-run breaker count`);
    } else if (execResult.reason === 'spawn_deduplicated') {
      console.warn(`[dispatch] spawn_deduplicated detected — skipping cecelia-run breaker count`);

    } else {
      if (!scopedFleet) {
        await recordFailure(isOpenclawSurface(nextTask) ? 'openclaw-agent' : isScriptSurface(nextTask.task_type) ? SCRIPT_BREAKER_KEY : 'cecelia-run');
      }

      // dispatch-fail-autoblock：连续失败计数 + 自动隔离
      // configError / spawn_deduplicated 已在上方 early-return，此处只处理真实执行失败。
      try {
        const metaRow = await pool.query(
          `SELECT metadata FROM tasks WHERE id = $1`,
          [nextTask.id]
        );
        const currentMeta = metaRow.rows[0]?.metadata || {};
        const prevCount = currentMeta.dispatch_fail_consecutive ?? 0;
        const newCount = prevCount + 1;

        await pool.query(
          `UPDATE tasks SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('dispatch_fail_consecutive', $2::int) WHERE id = $1`,
          [nextTask.id, newCount]
        );

        if (newCount >= DISPATCH_FAIL_AUTOBLOCK_THRESHOLD) {
          console.warn(`[dispatch] task ${nextTask.id} hit dispatch_fail_autoblock threshold (${newCount}/${DISPATCH_FAIL_AUTOBLOCK_THRESHOLD}), blocking task`);
          try {
            await blockTask(nextTask.id, {
              reason: 'dispatch_fail_autoblock',
              detail: {
                reason_code: classifyDispatchReasonCode(execResult),
                consecutive_failures: newCount,
                last_error: String(execResult.error || execResult.reason || 'executor_failed'),
                blocked_at_tick: new Date().toISOString(),
              },
            });
          } catch (blockErr) {
            console.error(`[dispatch] blockTask failed for task ${nextTask.id}: ${blockErr.message}`);
          }
          try {
            await raise('P2', 'dispatch_fail_autoblock', `task ${nextTask.id} blocked after ${newCount} consecutive dispatch failures`);
          } catch (raiseErr) {
            console.error(`[dispatch] raise failed for dispatch_fail_autoblock (task ${nextTask.id}): ${raiseErr.message}`);
          }
        }
      } catch (autoblockErr) {
        console.warn(`[dispatch] dispatch-fail-autoblock counter update failed (task ${nextTask.id}) (non-fatal): ${autoblockErr.message}`);
      }
    }
    await logTickDecision(
      'tick',
      `Executor failed, task reverted to queued: ${execResult.error || execResult.reason}`,
      { action: 'executor_failed', task_id: nextTask.id, reason: execResult.reason, error: execResult.error, configError: !!execResult.configError },
      { success: false }
    );
    // 停车与配置错误都不是执行故障，统计口径与返回体 reason 分开记，别混进 executor_failed
    // （dispatch_stats.failure_reasons 是自由键计数，下游无枚举约束，已确认无硬编码消费方）。
    const failureReason = needsRebase
      ? 'needs_rebase'
      : (execResult.configError ? 'config_error' : 'executor_failed');
    await recordDispatchResult(pool, false, failureReason, undefined, nextTask.id);
    return { dispatched: false, reason: failureReason, task_id: nextTask.id, error: execResult.error || execResult.reason, configError: !!execResult.configError, actions };
  }

  // openclaw-agent 成功：给它自己的熔断记一笔成功（HALF_OPEN → CLOSED），与 cecelia-run 互不牵连。
  // 这里已经在 try 内、postClaimException 的覆盖范围里，而 agent 早就 spawn 出去了——
  // 所以必须自己吞掉异常：一旦让它冒到兜底，就会放 claim + 标 status='failed'，
  // 下个 tick 把同一个还在跑的任务再派一遍（比丢一笔事后记账糟得多）。
  if (nextTask.task_type!=='qiumi_task' && (isOpenclawSurface(nextTask) || isScriptSurface(nextTask.task_type))) {
    const breakerKey = isOpenclawSurface(nextTask) ? 'openclaw-agent' : SCRIPT_BREAKER_KEY;
    try {
      await recordSuccess(breakerKey);
    } catch (e) {
      tickLog(`[dispatcher] recordSuccess(${breakerKey}) 失败（不影响已 spawn 的任务）: ${e.message}`);
    }
  }
  } catch (err) {
    return await postClaimException(err);
  }
  break;
  } // candidateLoop

  // ─────────────────────────────────────────────────────────────────────────
  // triggerCeceliaRun 已经 success=true → task 已真正派发出去（进程/graph 已 spawn）。
  // 下面全是"事后记账"（事件广播/working_memory/日志/统计），任何一步失败都绝不能
  // 触发释放 claim / 标 failed（否则下个 tick 会把已经在跑的同一个 task 重新派发一次，
  // 造成重复执行 —— 比修复前的死锁问题更糟）。只记日志，吞掉异常。
  // ─────────────────────────────────────────────────────────────────────────

  // dispatch-fail-autoblock：派发成功 → 重置 dispatch_fail_consecutive 计数
  // 放在 bookkeeping 块之前，与 setupSuccessQuerySequence 的 query 序列对齐。
  try {
    const metaRowSuccess = await pool.query(
      `SELECT metadata FROM tasks WHERE id = $1`,
      [nextTask.id]
    );
    const successMeta = metaRowSuccess.rows[0]?.metadata || {};
    const prevFailCount = successMeta.dispatch_fail_consecutive ?? 0;
    if (prevFailCount > 0) {
      await pool.query(
        `UPDATE tasks SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2 -- dispatch_fail_consecutive reset`,
        [{ dispatch_fail_consecutive: 0 }, nextTask.id]
      );
      tickLog(`[dispatch] task ${nextTask.id} dispatch succeeded, reset dispatch_fail_consecutive from ${prevFailCount} to 0`);
    }
  } catch (resetErr) {
    console.error(`[dispatch] dispatch-fail-autoblock reset failed (non-fatal): ${resetErr.message}`);
  }

  try {
    _lastDispatchTime = Date.now();

    // Publish WebSocket event: task started (non-blocking, errors don't break dispatch)
    try {
      publishTaskStarted({
        id: nextTask.id,
        run_id: execResult.runId,
        title: nextTask.title
      });

      // Executor status is now available via GET /api/brain/slots (slot budget)
    } catch (wsErr) {
      console.error(`[tick] WebSocket broadcast failed: ${wsErr.message}`);
    }

    await emit('task_dispatched', 'tick', {
      task_id: nextTask.id,
      title: nextTask.title,
      run_id: execResult.runId,
      success: execResult.success
    });

    // Record dispatch info in working_memory
    await pool.query(`
      INSERT INTO working_memory (key, value_json, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
    `, [TICK_LAST_DISPATCH_KEY, {
      task_id: nextTask.id,
      task_title: nextTask.title,
      run_id: execResult.runId,
      dispatched_at: new Date().toISOString(),
      success: execResult.success
    }]);

    await logTickDecision(
      'tick',
      `Dispatched cecelia-run for task: ${nextTask.title}`,
      { action: 'dispatch', task_id: nextTask.id, run_id: execResult.runId },
      execResult
    );

    actions.push({
      action: 'dispatch',
      task_id: nextTask.id,
      title: nextTask.title,
      run_id: execResult.runId,
      success: execResult.success
    });

    // Record pre-flight check statistics
    try {
      const { getPreFlightStats } = await import('./pre-flight-check.js');
      const stats = await getPreFlightStats(pool);
      await pool.query(`
        INSERT INTO working_memory (key, value_json, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
      `, ['pre_flight_stats', stats]);
    } catch (statsErr) {
      console.error(`[dispatch] Failed to record pre-flight stats: ${statsErr.message}`);
    }

    // run 原语兜底：executor 漏斗已按 runId 落过行则幂等 no-op；这里保证「有 dispatched 事件必有 run」
    // （dispatched 事件带 task_id 是裸跑检测的 join 键——此前恒为 NULL，检测无从谈起）。
    await startRunForExecResult({ task: nextTask, execResult, source: 'dispatcher' });

    // Record dispatch success to rolling window stats
    await recordDispatchResult(pool, true, null, undefined, nextTask.id);
  } catch (bookkeepingErr) {
    // 事后记账失败：task 已经真实派发成功，绝不能释放 claim / 标 failed，只记日志。
    console.error(`[dispatch] post-success bookkeeping failed for task=${nextTask.id} (dispatch itself succeeded, claim NOT released): ${bookkeepingErr.message}`);
  }

  // Wave-2 断链修复：派发成功计入当日 actions（fire-and-forget，吞错）
  incrementActionsToday(1).catch(() => {});
  return { dispatched: true, task_id: nextTask.id, run_id: execResult.runId, actions };
}
