import {normalizeRunReview} from '../workflow-foundation/run-report.js';

const categories = new Map(Object.entries({
  platform:'底座', agent:'Agent', workflow:'流程', skill:'Skill',
  infrastructure:'基础设施', provider:'外部服务', data:'业务数据', unknown:'待定位',
}));
const statusText = new Map([['completed','完成'],['blocked','受阻'],['failed','失败']]);

export function taskRunReportBlocks(report) {
  if (report?.schema_version !== 1 || !statusText.has(report.status)) return [];
  const cost = report.cost;
  const price = Number.isFinite(cost?.amount) && cost.amount >= 0 && /^[A-Z]{3}$/.test(cost.currency)
    && /^[a-zA-Z0-9_.-]{1,64}$/.test(cost.rate_version)
    ? `估算成本 ${cost.amount} ${cost.currency}（费率 ${cost.rate_version}）` : '成本未知';
  const lines = ['运行报告 · ' + statusText.get(report.status) + ' · ' + price];
  if (report.launch_state === 'not_started') {
    lines.push('未启动，未授予业务执行权');
  } else {
    const keys = Array.isArray(report.activity_keys) ? report.activity_keys : [];
    const delivered = Array.isArray(report.delivered_keys) ? report.delivered_keys.length : '未知';
    lines.push(`Activity 交件 ${delivered}/${keys.length || '未知'}`);
    const review = normalizeRunReview(report.review, {
      task_id:report.task_id,run_id:report.run_id,contract:{activities:keys.map(key => ({key}))},
    });
    if (review) {
      const goal = review.goal_met === null ? '未知' : review.goal_met ? '达成' : '未达成';
      lines.push(`主 Agent 自评 · 目标${goal} · 记录问题 ${review.issues.length} 项`);
      for (const issue of review.issues) {
        lines.push([issue.activity_id ?? '全程',categories.get(issue.category),
          issue.recovered ? '已恢复' : '未恢复',issue.lesson].join(' · '));
      }
      lines.push('优化建议 · ' + review.suggestion);
    } else {
      lines.push('未收到有效复盘');
    }
  }
  const rich_text = lines.join('\n').match(/[\s\S]{1,950}/gu).map(content => ({type:'text',text:{content}}));
  return [{object:'block',type:'paragraph',paragraph:{rich_text}}];
}
