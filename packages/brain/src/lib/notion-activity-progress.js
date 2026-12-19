import { validNativeWorkflowVerification, validWorkflowResult } from '../workflow-foundation/workflow-result.js';
import { digest } from '../orchestrator/commander-decision.js';
import { acceptsFoundationActivity, preflightDiagnostic } from '../workflow-foundation/receipts.js';
import { SKILL_DELIVERIES_MODE } from '../workflow-foundation/workflow-result.js';

import { redactFailureText } from './workflow-failure.js';

export function publicFoundationFailureOf(task) {
  if ((task.source ?? task.payload?.source) !== 'notion_foundation'
    || !['failed', 'blocked'].includes(task.status)) return null;
  const { foundation_runner: runner, foundation_reconciliation: receipt, foundation_result: result } = task.result ?? {};
  if (!runner?.run_id || runner.task_id !== task.id || receipt?.run_id !== runner.run_id
    || receipt.status !== task.status) return '';
  if (task.status === 'failed' && receipt.dbos_status === 'NOT_STARTED' && !runner.run && result === undefined) {
    const reason = receipt.reason_code;
    if (reason === 'foundation_worker_auth_profile_missing') return '未配置所选身份，任务未启动，也未切换账号';
    if (reason === 'foundation_auth_mode_conflict') return '执行身份与派单不匹配，任务未启动';
    return typeof reason === 'string' && /^[a-z][a-z0-9_]{1,100}$/.test(reason) ? reason : '';
  }
  if (result !== null && (result?.task_id !== task.id || result.run_id !== runner.run_id)) return '';
  try {
    if (digest(result) !== receipt.result_sha256) return '';
  } catch { return ''; }

  const reported = result?.workflow_result;
  const reason = task.status === 'blocked' && task.blocked_detail?.run_id === runner.run_id
    ? task.blocked_detail.reason
    : reported?.status === 'failed' ? reported.summary : result?.reason;
  if (typeof reason !== 'string') return '';
  return redactFailureText(reason).trim().split(/\r?\n/, 1)[0].slice(0, 600);
}

// 中英文页面使用同一份工作流活动定义和执行回执。
export function preflightBlockOf(task) {
  if(task.status!=='blocked'||task.blocked_reason!=='foundation_needs_review')return '';
  const detail=task.blocked_detail, reconciliation=task.result?.foundation_reconciliation;
  const result=task.result?.foundation_result, diagnostic=preflightDiagnostic(detail?.diagnostic);
  const original=preflightDiagnostic(result?.diagnostic);
  if(!diagnostic||!original||!detail.run_id||reconciliation?.status!=='blocked'||reconciliation.dbos_status!=='SUCCESS'||
     detail.run_id!==reconciliation.run_id||detail.run_id!==result.run_id||result.task_id!==task.id||
     result.status!=='needs_review'||diagnostic.action_id!==original.action_id||diagnostic.activity_key!==original.activity_key||
     diagnostic.receipt_sha256!==original.receipt_sha256)return '';
  try{if(digest(result)!==reconciliation.result_sha256)return '';}catch{return '';}
  return '设备预检已尝试自动重连一次，仍未能验证设备连接';
}
export function verifiedNativeResult(task) {
  if (task.status !== 'completed') return null;
  const { foundation_runner: job, foundation_reconciliation: reconciliation, foundation_result: result } = task.result ?? {};
  const run = job?.run;
  if (job?.execution_mode !== 'native-parent' || !run || !run.run_id || !task.id
      || job.task_id !== task.id || run.task_id !== task.id || result?.task_id !== task.id
      || job.run_id !== run.run_id || result.run_id !== run.run_id || result.status !== 'agent_exited'
      || reconciliation?.run_id !== run.run_id || reconciliation.status !== 'completed'
      || reconciliation.dbos_status !== 'SUCCESS' || reconciliation.dbos_workflow_id !== `commander-foundation:${run.run_id}`
      || reconciliation.definition_sha256 !== run.definition_sha256) return null;

  const activities = run.contract?.activities;
  if (!Array.isArray(activities) || !activities.length || !Array.isArray(task.workflow_activities)
      || activities.length !== task.workflow_activities.length
      || !activities.every((a, index) => a?.key && a.key === task.workflow_activities[index]?.id)) return null;
  const { definition_sha256, ...definition } = run;
  const receipt = result.workflow_result;
  try {
    if (digest(definition) === definition_sha256 && digest(result) === reconciliation.result_sha256
        && validWorkflowResult(receipt, run)
        && validNativeWorkflowVerification(result.workflow_verification, receipt, run, job.result_verifier_sha256)) return receipt;
  } catch { /* 冻结结果不完整时保留活动回执。 */ }
  return null;
}

export function activityProgressOf(task, diagnostic=preflightBlockOf(task), nativeResult=verifiedNativeResult(task)) {
  return [activityCountOf(task, nativeResult),diagnostic].filter(Boolean).join('\n');
}
function activityCountOf(task, nativeResult) {
  const activities = task.workflow_activities;
  const receipts = task.result?.foundation_result?.receipts;
  const live = task.foundation_activity_actions?.map(({ id, state, receipt }) => ({
    id, action: state === 'reserved' ? 'start' : acceptsFoundationActivity(receipt, id) ? 'pass' : 'fail',
  }));
  const events = task.result?.activity_events ?? live ?? (Array.isArray(receipts) ? receipts : [])
    .filter(receipt => receipt?.scope === 'activity' && receipt.activities?.length === 1 && receipt.activities[0]?.key === receipt.activity_key)
    .flatMap(receipt => {
      const verdict = receipt.activities[0]?.validator_verdict?.verdict;
      return verdict === 'pass' || verdict === 'fail' ? [{ id: receipt.activity_key, action: verdict }] : [];
    });
  if (!Array.isArray(activities) || activities.length === 0) return '';

  const ids = new Set();
  for (const activity of activities) {
    if (typeof activity?.id !== 'string' || !activity.id || ids.has(activity.id)
      || typeof activity.label !== 'string' || !activity.label.trim()) return '';
    ids.add(activity.id);
  }
  if (nativeResult) return `██████████ 100% · ${activities.length}/${activities.length} 已完成`;
  const reconciliation = task.result?.foundation_reconciliation;
  const receipt = task.result?.foundation_result?.workflow_result;
  if (task.status === 'completed' && reconciliation?.status === 'completed'
    && reconciliation.completion_mode === SKILL_DELIVERIES_MODE && reconciliation.dbos_status === 'SUCCESS'
    && receipt?.task_id === task.id && receipt.run_id === reconciliation.run_id && receipt.status === 'completed'
    && Array.isArray(receipt.deliveries) && receipt.deliveries.length === ids.size
    && new Set(receipt.deliveries.map(delivery => delivery?.activity_key)).size === ids.size
    && receipt.deliveries.every(delivery => ids.has(delivery?.activity_key))) {
    return `██████████ 100% · ${ids.size}/${ids.size} 已完成`;
  }
  if (!Array.isArray(events)) return '';
  const outcomes = new Map();
  for (const event of events) {
    if (!ids.has(event?.id) || !['start', 'pass', 'fail', 'delivered'].includes(event.action)
      || (event.action === 'delivered' && event.source !== 'native_agent')) return '';
    outcomes.set(event.id, event.action);
  }

  const total = activities.length;
  const native = events.some(event => event.source === 'native_agent');
  const delivered = id => ['pass', 'delivered'].includes(outcomes.get(id));
  const completed = activities.filter(activity => delivered(activity.id)).length;
  const percent = Math.floor(completed * 100 / total);
  const filled = Math.floor(completed * 10 / total);
  const preview = '█'.repeat(filled) + '░'.repeat(10 - filled) + ` ${percent}%`;
  const pendingIndex = activities.findIndex(activity => !delivered(activity.id));
  if (pendingIndex === -1) {
    const status = {failed:'失败',blocked:'受阻',cancelled:'已取消'}[task.status] ?? '待独立验收';
    const completion = native && task.status !== 'completed' ? `已交接，${status}` : '已完成';
    return `${preview} · ${total}/${total} ${completion}`;
  }

  const running = task.status === 'in_progress' ? [...outcomes].findLast(([, action]) => action === 'start')?.[0] : undefined;
  const finalizer = events.findLast(event => event.source === 'native_agent' && event.phase === 'finalize');
  if (finalizer) {
    const finalIndex = activities.findIndex(activity => activity.id === finalizer.id);
    const sourceActivities = activities.slice(0, finalIndex);
    const failedIndex = sourceActivities.findIndex(activity => outcomes.get(activity.id) === 'fail');
    const omitted = sourceActivities.filter(activity => !outcomes.has(activity.id)).length;
    const describe = (index, state) => `第 ${index + 1}/${total} 项：${activities[index].label.trim().slice(0, 120)} ${state}`;
    const finalState = { start: running === finalizer.id ? '执行中' : '未交接', delivered: '已交接', fail: '失败' }[finalizer.action];
    const status = { failed: '失败', blocked: '受阻', cancelled: '已取消' }[task.status];
    const finalDetail = describe(finalIndex, finalState);
    const leadWithFinalizer = failedIndex === -1 || running === finalizer.id;
    const current = leadWithFinalizer ? finalDetail : describe(failedIndex, status ?? '失败');
    const details = [
      leadWithFinalizer ? (failedIndex === -1 ? '' : describe(failedIndex, '失败')) : finalDetail,
      omitted ? `${omitted} 项未执行` : '',
    ].filter(Boolean);
    return [`${preview} · ${current}（已交接 ${completed}/${total}）`, ...details].join(' · ');
  }
  const nextIndex = running === undefined ? pendingIndex : activities.findIndex(activity => activity.id === running);
  const next = activities[nextIndex];
  const current = { failed: '失败', blocked: '受阻', cancelled: '已取消' }[task.status]
    ?? { start: '执行中', fail: '失败' }[outcomes.get(next.id)] ?? '待执行';
  return `${preview} · 第 ${nextIndex + 1}/${total} 项：${next.label.trim().slice(0, 120)} ${current}（${native ? '已交接' : '已完成'} ${completed}/${total}）`;
}
