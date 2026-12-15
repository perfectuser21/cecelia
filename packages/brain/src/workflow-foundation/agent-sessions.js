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
