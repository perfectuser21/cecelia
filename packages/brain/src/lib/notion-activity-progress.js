import { acceptsFoundationActivity } from '../workflow-foundation/receipts.js';

// 中英文页面使用同一份工作流活动定义和执行回执。
export function activityProgressOf(task) {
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
