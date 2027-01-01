import {categories,summarizeFollowup} from './run-followup.js';
import {UUID} from './contracts.js';

// 仅从执行账本取数。版本、归属、截止点均来自同一范围，任务输入不得自行指定租户。
// 保留数据库的微秒精度，翻页时同刻的多条运行按 run_id 分开。
const WINDOW_SQL = `
  WITH scoped AS NOT MATERIALIZED (
    SELECT r.run_id, r.task_id, b.release_id, r.started_at, r.ended_at, r.status, r.result, b.workflow_definition_version_id,
      CASE WHEN t.result #>> '{foundation_reconciliation,run_id}' = r.run_id
           THEN t.result #>> '{foundation_reconciliation,status}' END AS reconciled
    FROM task_runs r
    JOIN tasks t ON t.id = r.task_id
    JOIN run_definition_bindings b ON b.task_run_id = r.id AND b.run_id = r.run_id
    JOIN release_versions rls ON rls.id = b.release_id
    WHERE ($7::text IS NULL OR (rls.environment = 'production' AND split_part(rls.target,'/',1) = $7))
      AND t.tenant_id = $1 AND b.workflow_id = $2
      AND t.payload->>'source' IS DISTINCT FROM 'foundation_run_review'
      AND b.source_kind = 'internal' AND b.actor = 'commander-foundation'
      AND r.context->>'source' = 'commander-foundation'
      AND r.ended_at IS NOT NULL AND r.status IN ('success','failed','timeout','cancelled')
  ), batch AS (
    SELECT * FROM scoped
    WHERE ($3::text IS NULL OR (ended_at, run_id) <=
      (SELECT ended_at, run_id FROM scoped WHERE run_id = $3))
      AND ($4::timestamptz IS NULL OR (ended_at, run_id) < ($4, $5::text))
    ORDER BY ended_at DESC, run_id DESC LIMIT $6
  )
  SELECT run_id, task_id, release_id, workflow_definition_version_id, status, reconciled,
    to_char(ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ended_at,
    round(extract(epoch FROM ended_at - started_at)*1000)::float8 AS duration_ms,
    result->'run_report' AS report, result->'agent_sessions' AS sessions,
    result #>> '{foundation_result,workflow_result,status}' AS legacy_status,
    jsonb_path_query_array(COALESCE(result #> '{foundation_result,workflow_result,deliveries}',
      result #> '{foundation_result,receipts}'), '$[*].activity_key') AS legacy_keys
  FROM batch ORDER BY batch.ended_at DESC, run_id DESC`;

const validId = id => typeof id === 'string' && UUID.test(id);
function validCursor(cursor) {
  const end = cursor?.ended_at;
  if (!validId(cursor?.run_id) || typeof end !== 'string' ||
      !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(end)) return false;
  return Number.isFinite(Date.parse(end)) && new Date(end).toISOString() === end.slice(0,23)+'Z';
}

// 调用方从已认证的任务上下文提供 tenantId。未绑定租户的旧单不共享经验。
export async function loadInsightWindow(db,{tenantId,workflowId,limit=100,before=null,throughRunId=null,machineId=null}={}) {
  if (typeof tenantId !== 'string' || !tenantId.trim() || !validId(workflowId)
    || (machineId !== null && (typeof machineId !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(machineId)))
    || !Number.isInteger(limit) || limit < 1 || limit > 100
    || (throughRunId !== null && !validId(throughRunId))
    || (before !== null && !validCursor(before))) return null;
  const {rows} = await db.query(WINDOW_SQL,[tenantId,workflowId,throughRunId,
    before?.ended_at ?? null,before?.run_id ?? null,limit+1,machineId]);
  return rows;
}

export async function loadRunInsights(db,options={}) {
  const rows = await loadInsightWindow(db,options);
  if (!rows) return null;
  const {workflowId,limit=100,throughRunId=null} = options;
  const last = rows[limit-1];
  return {
    workflow_id:workflowId,through_run_id:throughRunId ?? rows[0]?.run_id ?? null,
    ...summarizeRunInsights(rows.slice(0,limit)),
    next_before: rows.length > limit ? {ended_at:last.ended_at,run_id:last.run_id} : null,
  };
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const round = n => Number(n.toFixed(6));
const validKey = k => typeof k === 'string' && /^[A-Za-z0-9_.:/-]{1,128}$/.test(k);

function latency(rows) {
  const values = rows.map(row=>row.duration_ms).filter(count).sort((a,b)=>a-b);
  const percentile = p => values[Math.ceil(values.length * p)-1] ?? null;
  return {timed:values.length,p50_ms:percentile(0.5),p95_ms:percentile(0.95)};
}

function outcomes(rows) {
  const completed = rows.filter(r=>r.status==='success').length;
  const blocked = rows.filter(r=>r.status!=='success' && (r.report?.status==='blocked' ||
    r.reconciled==='blocked' || r.legacy_status==='needs_review')).length;
  return {
    sample_size:rows.length,completed,blocked,failed:rows.length-completed-blocked,
    success_rate:rows.length ? round(completed/rows.length) : null,...latency(rows),
  };
}

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(row);
  }
  return groups;
}

const hasTokens = s => count(s.tokens_in) && count(s.tokens_out);
function modelUsage(sessions) {
  return Array.from(groupBy(sessions,s=>validKey(s.model) ? s.model : null),([model,rows])=>{
    const sum = key => {
      const values = rows.map(r=>r[key]).filter(count);
      return values.length ? values.reduce((total,n)=>total+n,0) : null;
    };
    return {
      model,sessions:rows.length,token_sessions:rows.filter(hasTokens).length,
      tokens_in:sum('tokens_in'),tokens_out:sum('tokens_out'),cached_tokens:sum('cached_tokens'),
      ...latency(rows),
    };
  });
}

function activityUsage(sessions) {
  const child = sessions.filter(s=>s.activity_id!==null);
  return Array.from(groupBy(child,s=>s.activity_id),([activity_id,rows])=>({
    activity_id,attempts:rows.length,retries:rows.filter(s=>s.attempt>1).length,
    delivered:rows.filter(s=>s.outcome==='delivered').length,
    aborted:rows.filter(s=>s.status==='aborted').length,...latency(rows),
  })).sort((a,b)=>b.p95_ms-a.p95_ms);
}

function issueStats(reviews) {
  const issues = new Map();
  for (const review of reviews) {
    for (const issue of review.issues) {
      if (!categories.has(issue?.category) || typeof issue.recovered !== 'boolean') continue;
      const {activity_id,category} = issue;
      if (activity_id!==null && !validKey(activity_id)) continue;
      const id = JSON.stringify([activity_id,category]);
      const item = issues.get(id) ?? {activity_id,category,count:0,recovered:0};
      item.count++;
      if (issue.recovered) item.recovered++;
      issues.set(id,item);
    }
  }
  return Array.from(issues.values()).sort((a,b)=>b.count-a.count);
}

// 按最近执行顺序比较两个定义版本。只给出观测差异，不从样本量不足的结果推断因果。
function compareVersions([latest,previous]) {
  if (!previous) return null;
  return {
    latest:latest.workflow_definition_version_id,previous:previous.workflow_definition_version_id,
    success_rate_delta:round(latest.success_rate-previous.success_rate),
    p50_ms_delta:latest.timed && previous.timed ? latest.p50_ms-previous.p50_ms : null,
  };
}

// 经验只含结构化统计与固定建议码。历史复盘、业务文本、工具输出不进入下一单上下文。
export function summarizeRunInsights(input) {
  const rows = input.map(r=>({...r,report:r.report?.schema_version===1 ? r.report : null}));
  const versions = Array.from(groupBy(rows,r=>r.workflow_definition_version_id),([id,batch])=>({
    workflow_definition_version_id:id,...outcomes(batch),followup:summarizeFollowup(batch),
  }));
  const reviews = rows.map(r=>r.report?.review).filter(review=>Array.isArray(review?.issues));
  const sessionSets = rows.map(r=>Array.isArray(r.sessions)
    ? r.sessions.filter(s=>s?.activity_id===null || validKey(s?.activity_id)) : []).filter(s=>s.length);
  const sessions = sessionSets.flat();
  const activities = activityUsage(sessions);
  const issues = issueStats(reviews);
  const regression = compareVersions(versions);
  const recommendations = new Set();
  if (regression?.success_rate_delta<0 || regression?.p50_ms_delta>0) recommendations.add('compare_version_regression');
  if (activities.some(a=>a.retries>0)) recommendations.add('inspect_retries');
  if (reviews.length < rows.length || sessionSets.length < rows.length) recommendations.add('check_coverage');
  for (const {category,count,recovered} of issues) if (count>recovered) recommendations.add('review_'+category);
  // 仅累计明确币种的账单。不用总 Token 倒推有缓存折扣的费用。
  const costs = rows.map(r=>r.report?.cost).filter(c=>validKey(c?.rate_version) &&
    typeof c.currency==='string' && /^[A-Z]{3}$/.test(c.currency) && Number.isFinite(c.amount) && c.amount>=0);
  const totals = Array.from(groupBy(costs,c=>c.currency+'-'+c.rate_version).values(),group=>({
    currency:group[0].currency,rate_version:group[0].rate_version,runs:group.length,
    amount:Number(group.reduce((sum,c)=>sum+c.amount,0).toFixed(10)),
  }));
  return {
    ...outcomes(rows),versions,regression,activities,models:modelUsage(sessions),issues,
    goals_met:reviews.filter(r=>r.goal_met===true).length,
    goals_assessed:reviews.filter(r=>typeof r.goal_met==='boolean').length,
    costs:totals,
    coverage:{
      report_runs:rows.filter(r=>r.report).length,review_runs:reviews.length,session_runs:sessionSets.length,
      sessions:sessions.length,token_sessions:sessions.filter(hasTokens).length,cost_runs:costs.length,
    },
    recommendations:[...recommendations],
  };
}
