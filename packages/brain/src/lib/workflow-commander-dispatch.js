import { execFile as nodeExecFile } from 'node:child_process';
import { SSH_BASE_ARGS } from './ssh-args.js';
import { sshRun } from './ssh-exec.js';
import { resolvePrimaryWorkerId, sshTargetFor } from '../machine-registry.js';
import { parseReceipt, isSafeRunId } from '../openclaw-agent-executor.js';
import { resolveWorkflowConfig } from './factory-workflow-config.js';
import { withinPublishHours } from './factory-pusher.js';
import { releaseDeviceLocksHeldBy } from '../device-lock-helpers.js';
import { finalizeTask } from './task-terminal.js';
import { recordTaskEventSafe } from './task-event-log.js';
import { finishRun } from './task-run.js';

import { isLeadgenTask } from './leadgen-dispatch-contract.js';
import { dispatchLeadgenTask,reapLeadgenTask } from './leadgen-dispatch.js';
import { createWorkflowCommonAdapter } from './workflow-common-runner-adapter.js';
import { reconcileCommanderV2 } from './commander-v2-control.js';

export const WORKFLOW_DISPATCH_TASK_TYPE = 'workflow_dispatch';
const BATCH = 3;
const REAP_SSH_TIMEOUT_MS = 15_000;

/** 取文本里最后一个 `COMMANDER_RESULT {json}`；没有或坏 → null。 */
export function parseCommanderResult(text) {
  if (typeof text !== 'string') return null;
  const hits = [...text.matchAll(/COMMANDER_RESULT\s+(\{[^\n]*)/g)];
  if (!hits.length) return null;
  try {
    const v = JSON.parse(hits[hits.length - 1][1].trim());
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

export const DELIVERY_BEGIN = '===WFD_DELIVERY_BEGIN===';
export const DELIVERY_END = '===WFD_DELIVERY_END===';

/** 从收割输出里抽外壳 delivery.json 分隔块：{ delivery: 对象|null, rest: 剥掉分隔块后的文本 }；run_id 不符按没有。 */
export function parseDeliveryBlock(text, runId) {
  const s = typeof text === 'string' ? text : '';
  const i = s.indexOf(DELIVERY_BEGIN);
  const j = i >= 0 ? s.indexOf(DELIVERY_END, i) : -1;
  if (i < 0 || j < 0) return { delivery: null, rest: s };
  const rest = s.slice(0, i) + s.slice(j + DELIVERY_END.length).replace(/^\n/, '');
  try {
    const v = JSON.parse(s.slice(i + DELIVERY_BEGIN.length, j).trim());
    const ok = v && typeof v === 'object' && !Array.isArray(v) && v.run_id === runId;
    return { delivery: ok ? v : null, rest };
  } catch {
    return { delivery: null, rest };
  }
}

/** 工厂单没拿到外壳交付（起跑前失败 / 文件缺）：收割补一份标明来源的失败交付，让裁判能计、推进器不空转。 */
function synthesizedDelivery(runId, reason, result) {
  return {
    source: 'reaper_synthesized',
    run_id: runId,
    claimed_result: 'failed',
    lock_released: null,
    side_effects: [],
    readback: { publish_attempts: null },
    final_evidence: [],
    fail_reason: reason || `commander_${result?.status || 'unknown'}`,
    commander_skill: null,
  };
}

const defaultSshProbe = (args) => sshRun(nodeExecFile, args, { timeout: REAP_SSH_TIMEOUT_MS, encoding: 'utf8' });
const defaultReleaseLock = (taskId) => releaseDeviceLocksHeldBy(taskId);

async function failQueued(pool, id, reason, extra = {}) {
  await finalizeTask(pool, id, 'failed', {
    set: { error_message: reason },
    mergeResult: { workflow_dispatch: { reason, ...extra, at: new Date().toISOString() } },
    onlyIfStatus: ['queued', 'in_progress'],
  });
}

/** 派发一轮：返回 { dispatched, waiting, failed, skipped }。 */
export async function dispatchWorkflowCommanderTasks(pool, deps = {}) {
  const now = deps.now ?? (() => new Date());
  const roundStarted=Date.now();
  const recordEvent = deps.recordEvent ?? recordTaskEventSafe;
  const out = { dispatched: 0, waiting: 0, failed: 0, skipped: 0 };
  const { rows } = await pool.query(
    `SELECT * FROM tasks
      WHERE task_type = '${WORKFLOW_DISPATCH_TASK_TYPE}' AND status = 'queued' AND claimed_by IS NULL
      AND NOT COALESCE(payload ? 'common_runner',false)
      AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
      AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.key=tasks.payload->>'workflow_key' AND w.status='paused' AND w.key=ANY(ARRAY['douyin_video_discovery','douyin_video_processing','douyin_comment_scoring','douyin_lead_outreach']))
      ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, created_at ASC
      LIMIT ${BATCH * 10}`,
  );
  for (const t of rows ?? []) {
    if(out.dispatched>=BATCH||Date.now()-roundStarted>=45_000)break;
    if (isLeadgenTask(t)) { const state=await dispatchLeadgenTask(pool,t,deps.leadgen??{}); out[state]++; continue; }
    if(t.payload?.commander_protocol!==undefined&&t.payload.commander_protocol!=='commander-v2'){
      await failQueued(pool,t.id,'workflow_dispatch_unsupported_protocol');out.failed++;continue;
    }
    const cfg=(deps.resolveConfig??resolveWorkflowConfig)(t.payload?.workflow_key);
    if(cfg&&!withinPublishHours(now(),cfg.publish_hours)){out.skipped++;continue;}
    try{
      const result=await(deps.workflowCommonDispatch??((db,task)=>createWorkflowCommonAdapter(db,deps.workflowCommon??{}).dispatch(task.id)))(pool,t);
      if(result.dispatched)out.dispatched++;else out.waiting++;
    }catch(error){
      // 缺失正式输入/固定source不能回退到AI整块执行，也不能伪装业务已迁移成功。
      await recordEvent(pool,t.id,'workflow_common_preflight_rejected',{reason:String(error.message).slice(0,400)});out.waiting++;
    }
  }
  return out;
}

/** 收割一轮：返回 { completed, failed }。 */
export async function reapWorkflowCommanderRuns(pool, deps = {}) {
  const sshProbe = deps.sshProbe ?? defaultSshProbe;
  const releaseLock = deps.releaseLock ?? defaultReleaseLock;
  const out = { completed: 0, failed: 0 };
  const { rows } = await pool.query(
    `SELECT id, payload->>'run_id' AS run_id, payload,result FROM tasks
      WHERE task_type = '${WORKFLOW_DISPATCH_TASK_TYPE}' AND status = 'in_progress' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1' AND (payload->>'run_id' IS NOT NULL OR result ? 'workflow_common_runner')
      ORDER BY started_at ASC NULLS FIRST LIMIT 10`,
  );
  for (const row of rows ?? []) {
    if(row.result?.workflow_common_runner){
      const result=await createWorkflowCommonAdapter(pool,deps.workflowCommon??{}).inspect(row);
      if(result.central_run?.recording_status==='confirmed'){if(result.central_run.status==='success')out.completed++;else out.failed++;}continue;
    }
    if (isLeadgenTask(row)) { const state=await reapLeadgenTask(pool,row,deps.leadgen??{}); if(state)out[state]++; continue; }
    if (row.payload?.commander_protocol === 'commander-v2') continue;
    if (!isSafeRunId(row.run_id)) continue;
    let stdout;
    try {
      const target = deps.target ?? sshTargetFor(resolvePrimaryWorkerId());
      stdout = await sshProbe([...SSH_BASE_ARGS, target,
        `if [ -f ~/brain-runs/${row.run_id}.exit ]; then echo EXIT=$(cat ~/brain-runs/${row.run_id}.exit); `
        + `if [ -f ~/wf-agent-runs/${row.run_id}/delivery.json ]; then echo '${DELIVERY_BEGIN}'; head -c 200000 ~/wf-agent-runs/${row.run_id}/delivery.json; echo; echo '${DELIVERY_END}'; fi; `
        + `tail -c 40000 ~/brain-runs/${row.run_id}.log 2>/dev/null; else echo NO_EXIT; fi`]);
    } catch (err) {
      console.warn(`[workflow-dispatch] 收割 ${row.run_id} 探测失败: ${err.message}`);
      continue;
    }
    const m = String(stdout).match(/^EXIT=(\d+)/m);
    if (!m) continue;
    const exit = parseInt(m[1], 10);
    const { delivery: shellDelivery, rest } = parseDeliveryBlock(String(stdout).replace(/^EXIT=\d+\n?/m, ''), row.run_id);
    const tail = rest;
    const receipt = parseReceipt(exit, tail);
    const result = parseCommanderResult(receipt.text) ?? parseCommanderResult(tail);
    let status = 'failed';
    let reason = null;
    if (exit !== 0) reason = `openclaw_agent_exit_${exit}`;
    else if (!result) reason = 'commander_result_missing';
    else if (result.status === 'completed') status = 'completed';
    else reason = `commander_${String(result.status || 'unknown').replace(/[^a-z_]/gi, '')}`;
    const isFactory = row.payload?.factory_dispatch === true;
    const delivery = shellDelivery ?? (isFactory ? synthesizedDelivery(row.run_id, reason, result) : null);
    const commanderSkill = result?.commander_skill ?? shellDelivery?.commander_skill ?? null;
    await finalizeTask(pool, row.id, status, {
      ...(reason ? { set: { error_message: reason } } : {}),
      mergeResult: { receipt, commander_result: result, evidence: result?.evidence ?? [], commander_skill: commanderSkill, ...(delivery ? { delivery } : {}) },
      onlyIfStatus: 'in_progress',
    });
    await releaseLock(row.id);
    await finishRun({ runId: row.run_id, status: status === 'completed' ? 'completed' : 'failed', exitCode: exit, error: reason ?? undefined, result: { commander_skill: commanderSkill } }, { pool });
    await recordTaskEventSafe(pool, row.id, 'workflow_dispatch_reaped', { run_id: row.run_id, exit, status, reason, tag: result?.tag ?? null, commander_skill: commanderSkill, delivery: shellDelivery ? 'shell' : (delivery ? 'synthesized' : 'none') });
    out[status === 'completed' ? 'completed' : 'failed']++;
  }
  return out;
}

/** scheduler job 入口：先收后派（收完放锁，同一轮就能派下一张）。 */
export async function runWorkflowCommanderDispatch(pool, deps = {}) {
  const controlled = await reconcileCommanderV2(pool, deps);
  const reaped = await reapWorkflowCommanderRuns(pool, deps);
  const dispatched = await dispatchWorkflowCommanderTasks(pool, deps);
  const errors = controlled.filter(row => row.error).length;
  return { reaped, dispatched, controlled,
    ...(errors ? { ok: false, error: `commander_reconciliation_failed: ${errors}` } : {}) };
}
