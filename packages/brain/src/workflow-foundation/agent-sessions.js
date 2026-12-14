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

export function agentRunMetrics(proof, contract, events) {
  if (!Array.isArray(proof.sessions)) return {};
  const activities = new Set(contract.activities.map(activity => activity.key));
  const threads = new Map();
  for (const row of proof.sessions) {
    if (typeof row?.thread_id !== 'string' || !UUID.test(row.thread_id)) continue;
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
  for (const delivery of proof.result.workflow_result.deliveries ?? [])
    outcomes.set(delivery.activity_key, 'delivered');

  const start = row => row.started_at ? Date.parse(row.started_at) : Infinity;
  const sessions = [...threads.values()].sort((a,b) => start(a) - start(b));
  // 业务回执只有活动级结论，不把最后一次交付倒填到先前的尝试。
  const latest = new Map();
  for (const session of sessions) {
    const prior = latest.get(session.activity_id);
    session.attempt = (prior?.attempt ?? 0) + 1;
    session.outcome = 'unknown';
    latest.set(session.activity_id, session);
  }
  for (const [key, session] of latest) session.outcome = outcomes.get(key) ?? 'unknown';
  return {agent_sessions: sessions};
}
