import { validNativeWorkflowVerification, validWorkflowResult } from '../workflow-foundation/workflow-result.js';
import { digest } from '../orchestrator/commander-decision.js';
import { acceptsFoundationActivity, preflightDiagnostic } from '../workflow-foundation/receipts.js';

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
  if (!Array.isArray(activities) || activities.length === 0 || !Array.isArray(events)) return '';

  const ids = new Set();
  for (const activity of activities) {
    if (typeof activity?.id !== 'string' || !activity.id || ids.has(activity.id)
      || typeof activity.label !== 'string' || !activity.label.trim()) return '';
    ids.add(activity.id);
  }
  if (nativeResult) return `██████████ 100% · ${activities.length}/${activities.length} 已完成`;
  const outcomes = new Map();
  for (const event of events) {
    if (!ids.has(event?.id) || !['start', 'pass', 'fail'].includes(event.action)) return '';
    outcomes.set(event.id, event.action);
  }

  const total = activities.length;
  const completed = activities.filter(activity => outcomes.get(activity.id) === 'pass').length;
  const percent = Math.floor(completed * 100 / total);
  const filled = Math.floor(completed * 10 / total);
  const preview = '█'.repeat(filled) + '░'.repeat(10 - filled) + ` ${percent}%`;
  const pendingIndex = activities.findIndex(activity => outcomes.get(activity.id) !== 'pass');
  if (pendingIndex === -1) return `${preview} · ${total}/${total} 已完成`;

  const running = task.status === 'in_progress' ? [...outcomes].findLast(([, action]) => action === 'start')?.[0] : undefined;
  const nextIndex = running === undefined ? pendingIndex : activities.findIndex(activity => activity.id === running);
  const next = activities[nextIndex];
  const current = { failed: '失败', blocked: '受阻', cancelled: '已取消' }[task.status]
    ?? { start: '执行中', fail: '失败' }[outcomes.get(next.id)] ?? '待执行';
  return `${preview} · 第 ${nextIndex + 1}/${total} 项：${next.label.trim().slice(0, 120)} ${current}（已完成 ${completed}/${total}）`;
}
