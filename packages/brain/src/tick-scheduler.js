// packages/brain/src/tick-scheduler.js
/**
 * tick-scheduler.js — Wave 2 纯调度层
 *
 * 职责：读 DB、读 guidance、检查 circuit breaker、调 dispatchNextTask。
 * 硬性约束：
 *   - 绝对不 await 任何 LLM 调用（thalamus / decision / rumination / planner）
 *   - 目标耗时 < 500ms（DB 查询 + dispatch）
 *   - 无 guidance 时使用 EXECUTOR_ROUTING 默认路由表兜底（记录日志）
 */
import pool from './db.js';
import { isDraining } from './drain.js';
import { readTickDispatchEnabled } from './tick-dispatch-gate.js';
import { dispatchNextTask } from './dispatcher.js';
import { isAllowed } from './circuit-breaker.js';
import { getGuidance } from './guidance.js';
import { canDispatch } from './alertness/index.js';

export const EXECUTOR_ROUTING = {
  dev_task:    'cecelia_bridge',
  code_review: 'cecelia_bridge',
  arch_review: 'cecelia_bridge',
  research:    'cecelia_bridge',
  harness:     'cecelia_bridge',
};

const MAX_AUTO_DISPATCHES = 20;
let _routingLoggedOnce = false;

function stopReason(canContinue) {
  if (canContinue && !canContinue()) return 'tick_stopped';
  if (canContinue && isDraining()) return 'draining';
  if (!isAllowed('dispatch')) return 'circuit_open';
  if (!canDispatch()) return 'alertness_disabled';
}

function mustStop(result) {
  return result.stopped || result.reason === 'draining' || result.reason === 'dispatch_exception'
    || result.execution_unknown || result.stateUnknown || result.needs_review;
}

async function dispatchLane(lane, canContinue, dispatchedIds) {
  let goalIds = null;
  if (lane === 'goals') {
    const { rows } = await pool.query(
      `SELECT id FROM key_results WHERE status IN ('active', 'in_progress', 'decomposing')`
    );
    goalIds = rows.map(r => r.id);
  }

  const options = {};
  if (canContinue) {
    const enabled = await readTickDispatchEnabled(pool);
    const reason = enabled ? stopReason(canContinue) : 'tick_disabled';
    if (reason) return { dispatched: false, reason, stopped: true };
    options.excludeTaskIds = [...dispatchedIds];
  }

  if (lane === 'code') {
    const result = await dispatchNextTask(null, { ...options, codeOnly: true });
    return result.dispatched ? { ...result, dispatch_lane: 'code' } : result;
  }
  if (goalIds.length) {
    return canContinue
      ? dispatchNextTask(goalIds, { ...options, excludeCode: true })
      : dispatchNextTask(goalIds);
  }

  const result = await dispatchNextTask(null, { ...options, nativeOnly: true });
  return {
    ...result,
    reason: result.reason === 'no_dispatchable_task' ? 'no_goals' : result.reason,
    ...(result.dispatched ? { dispatch_lane: 'native' } : {}),
  };
}

export async function runScheduler(canContinue) {
  const start = Date.now();
  const reason = stopReason(canContinue);
  if (reason) {
    return { dispatched: false, reason, elapsed_ms: Date.now() - start, guidance_found: false, dispatched_count: 0 };
  }

  const strategyGuidance = await getGuidance('strategy:global');
  const guidanceFound = !!strategyGuidance;

  if (strategyGuidance) {
    console.log('[tick-scheduler] 使用 consciousness-loop guidance:', JSON.stringify(strategyGuidance).slice(0, 120));
  } else if (!_routingLoggedOnce) {
    _routingLoggedOnce = true;
    console.log('[tick-scheduler] 无 guidance，使用 EXECUTOR_ROUTING 默认路由:', JSON.stringify(EXECUTOR_ROUTING));
  }

  const lanes = ['code', 'goals'];
  const dispatchedIds = new Set();
  let first;
  let codeDispatch;
  let last;
  while (lanes.length && dispatchedIds.size < MAX_AUTO_DISPATCHES) {
    const stopped = canContinue && stopReason(canContinue);
    if (stopped) {
      last = { dispatched: false, reason: stopped };
      break;
    }
    const lane = lanes.shift();
    try {
      last = await dispatchLane(lane, canContinue, dispatchedIds);
    } catch (error) {
      if (!first) throw error;
      last = { dispatched: false, reason: 'dispatch_exception', error: error.message };
      break;
    }
    if (lane === 'code') codeDispatch = last;
    else last = { ...last, code_dispatch: codeDispatch };

    if (last.dispatched) {
      first ??= last;
      if (!canContinue || !last.task_id || dispatchedIds.has(last.task_id)) break;
      dispatchedIds.add(last.task_id);
      lanes.push(lane);
    }
    if (mustStop(last)) break;
  }

  return {
    ...(first ?? last),
    ...(first && last !== first && (!last.dispatched || mustStop(last)) ? { batch_stop: last } : {}),
    dispatched_count: dispatchedIds.size || (first ? 1 : 0),
    elapsed_ms: Date.now() - start,
    guidance_found: guidanceFound,
  };
}
