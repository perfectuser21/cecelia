import {UUID} from './contracts.js';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function sessionFields(row) {
  const started_at = timestamp(row.started_at);
  const ended_at = timestamp(row.ended_at);
  const tokens_in = count(row.tokens_in);
  const cached = count(row.cached_tokens);
  return {
    thread_id: row.thread_id.toLowerCase(),
    activity_id: row.activity_id,
    started_at, ended_at,
    duration_ms: started_at && ended_at && ended_at >= started_at ? Date.parse(ended_at) - Date.parse(started_at) : null,
    model: typeof row.model === 'string' && /^[a-z0-9_.:/-]{1,128}$/i.test(row.model) ? row.model : null,
    tokens_in, tokens_out: count(row.tokens_out),
    cached_tokens: tokens_in !== null && cached > tokens_in ? null : cached,
    status: ['completed','aborted'].includes(row.status) ? row.status : 'unknown',
  };
}

// 一次 API 调用对应一次独立执行。只使用 DBOS 这次运行的受管调用账，不采信交件正文。
function apiCalls(result) {
  const report = result?.run_report;
  const ledger = report?.ledger;
  if (!Array.isArray(ledger?.calls) || !result.task_id || !result.run_id
      || [report,ledger.identity].some(row=>row?.task_id!==result.task_id || row?.run_id!==result.run_id)) return [];
  const iso = n => Number.isSafeInteger(n) && n>=0 && n<=8640000000000000 ? new Date(n).toISOString() : null;
  return ledger.calls.filter(call=>call?.provider==='openai_agents' && call.auth_mode==='api'
    && call.dispatch_status==='dispatched' && (call.role==='commander'
      || call.role==='activity' && typeof call.activity_key==='string')).map(call=>({
    thread_id:call.call_id,activity_id:call.role==='commander'?null:call.activity_key,
    started_at:iso(call.started_at_ms),ended_at:iso(call.ended_at_ms),model:call.model,status:call.status,
  }));
}

export function agentRunMetrics(proof, contract, events) {
  const records = Array.isArray(proof.sessions) ? proof.sessions : apiCalls(proof.result);
  if (!records.length) return {};
  const activities = new Set(contract.activities.map(activity => activity.key));
  const threads = new Map();
  for (const row of records) {
    if (typeof row?.thread_id !== 'string' || !(UUID.test(row.thread_id) || /^api:[a-f0-9]{64}$/.test(row.thread_id))) continue;
    if (row.activity_id !== null && !activities.has(row.activity_id)) continue;
    const session = sessionFields(row);
    if (!threads.has(session.thread_id)) threads.set(session.thread_id, session);
  }
  if (!threads.size) return {};

  const outcomes = new Map([[null, proof.status]]);
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.source === 'native_agent' && activities.has(event.id) && ['delivered','fail'].includes(event.action))
      outcomes.set(event.id, event.action);
  }
  for (const key of proof.verifiedActivityKeys ?? []) outcomes.set(key,'delivered');
  for (const delivery of proof.result?.workflow_result?.deliveries ?? [])
    outcomes.set(delivery.activity_key, 'delivered');

  // 仅在该活动所有尝试都有起点时按时间重排，否则保留 Worker 绑定顺序。
  const sessions = [...threads.values()];
  const positions = new Map();
  sessions.forEach(({activity_id}, i) => {
    if (!positions.has(activity_id)) positions.set(activity_id, []);
    positions.get(activity_id).push(i);
  });
  for (const [key, indices] of positions) {
    const attempts = indices.map(i => sessions[i]);
    if (attempts.every(row => row.started_at)) {
      attempts.sort((a,b) => Date.parse(a.started_at) - Date.parse(b.started_at));
    }
    attempts.forEach((session,i) => {
      session.attempt = i + 1;
      session.outcome = i === attempts.length - 1 ? outcomes.get(key) ?? 'unknown' : 'unknown';
      sessions[indices[i]] = session;
    });
  }
  return {agent_sessions: sessions};
}
