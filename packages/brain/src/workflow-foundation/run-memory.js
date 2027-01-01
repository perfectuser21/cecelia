import {loadRunInsights} from './run-insights.js';
import {enqueueRunReviews,reviewSubscriptions} from './run-subscriptions.js';

// 控制提示长度时先压缩长尾，保留窗口、分母、版本差异、覆盖率及省略计数。
function boundedInsights(summary) {
  const size = () => Buffer.byteLength(JSON.stringify(summary));
  while (size() > 65536) {
    const field = ['issues','activities','models','versions','costs']
      .filter(k => summary[k]?.length > 2)
      .sort((a,b)=>summary[b].length-summary[a].length)[0];
    if (!field) return null;
    const items = summary[field];
    const removed = items.splice(Math.ceil(items.length/2));
    summary.omitted ??= {};
    summary.omitted[field] = (summary.omitted[field] ?? 0) + removed.length;
  }
  return summary;
}

// 只在首次领取时取快照。续跑复用 foundation_runner，不随历史变化重建输入。
export async function attachRunInsights(db, job, subscriptions, read = loadRunInsights) {
  if (!job.tenant_id || job.release?.environment !== 'production' || !job.machine_id) return;
  const {workflow_id,release_id} = job.definition;
  await db.query('SAVEPOINT run_insights');
  try {
    const subscribed = (subscriptions ?? reviewSubscriptions()).some(s => s.tenant_id === job.tenant_id
        && s.machine_id === job.machine_id && s.workflow_id === workflow_id && s.release_id === release_id);
    const scope = subscribed ? {
      tenantId:job.tenant_id, machineId:job.machine_id,
      workflowId:job.input.workflow_id, throughRunId:job.input.through_run_id,
    } : {tenantId:job.tenant_id, machineId:job.machine_id, workflowId:workflow_id};
    const result = await read(db,scope);
    const history = result?.sample_size > 0 && boundedInsights(result);
    if (history) {
      // 翻页锚点只属于独立复盘；普通业务仅需统计。
      if (!subscribed) {
        delete history.through_run_id;
        delete history.next_before;
      }
      job.input.__run_insights = history;
    }
  } catch {
    // 统计暂不可用时，普通业务照常领取。独立复盘缺少统计时由其 Skill 明确报缺。
    await db.query('ROLLBACK TO SAVEPOINT run_insights');
    console.warn('[foundation] run_insights_unavailable');
  } finally {
    await db.query('RELEASE SAVEPOINT run_insights');
  }
}

// 空闲轮询不占用领取事务。多实例的最终幂等由任务登记负责。
export function idleReviewPoll(pool, enqueue = enqueueRunReviews) {
  const last = new Map();
  return async (input, result) => {
    if (input.task_id || result.job) return;
    const now = Date.now();
    for (const [machine, time] of last) if (now - time >= 60000) last.delete(machine);
    if (last.has(input.machine_id)) return;
    last.set(input.machine_id,now);
    try {
      await enqueue(pool,input.machine_id);
    } catch {
      console.warn('[foundation] run_review_poll_failed');
    }
  };
}
