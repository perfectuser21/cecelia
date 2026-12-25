import { recurringOwner } from './recurring-owner.js';

const boardQuery = `
  WITH recent AS (
    SELECT t.id, t.status, t.owner_role, t.executor_kind,
           t.queued_at AT TIME ZONE 'UTC' AS queued_at,
           t.payload->>'recurring_slot' AS slot,
           t.payload->'recurring_owner'->>'dept' AS dept,
           t.payload->'recurring_owner'->>'agent' AS agent,
           t.payload ? 'recurring_owner' AS has_snapshot,
           t.payload->>'host_id' AS host_id,
           t.payload->>'script_run_id' AS current_run,
           t.payload->'script_attempts'->0 IS NOT NULL AS retried,
           p.id AS plan_id, t.created_at,
           row_number() OVER (PARTITION BY p.id ORDER BY t.created_at DESC, t.id) AS n
    FROM tasks t
    JOIN recurring_tasks p ON p.is_active AND p.id::text =
      COALESCE(t.payload->>'recurring_task_id', to_jsonb(t)->>'recurring_task_id')
    WHERE t.trigger_source = 'recurring'
  )
  SELECT p.id AS plan_id, p.title, p.cron_expression, p.next_run_at,
         t.id, t.status, t.owner_role, t.executor_kind, t.queued_at, t.slot,
         t.dept, t.agent, t.has_snapshot, t.retried,
         ARRAY(SELECT d.created_at FROM dispatch_events d
               WHERE d.task_id = t.id AND d.event_type = 'dispatched'
               ORDER BY d.created_at, d.id) AS dispatched,
         ARRAY(SELECT jsonb_build_object(
                 'start', r.started_at, 'end', r.ended_at, 'status', r.status,
                 'machine', COALESCE(r.context->>'host',
                   CASE WHEN r.run_id = t.current_run THEN t.host_id END))
               FROM task_runs r WHERE r.task_id = t.id
               ORDER BY r.started_at, r.id) AS attempts
  FROM recurring_tasks p
  LEFT JOIN recent t ON t.plan_id = p.id AND t.n <= 10
  WHERE p.is_active
  ORDER BY p.title, p.id, t.n`;

function elapsed(start, end) {
  if (!start || !end) return null;
  const ms = new Date(end) - new Date(start);
  return ms >= 0 ? ms : null;
}

function label(value) {
  return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(value) ? value : null;
}

function instance(row, currentOwner) {
  const snapshot = label(row.dept) && label(row.agent) ? { dept: row.dept, agent: row.agent } : null;
  const owner = row.has_snapshot ? snapshot : currentOwner;
  const attempts = row.attempts.map(a => ({
    status: label(a.status), started_at: a.start, ended_at: a.end,
    machine: label(a.machine), execution_ms: elapsed(a.start, a.end),
  }));
  const dispatches = row.dispatched.map(at => ({
    at, source: 'Brain 调度器',
    machine: row.dispatched.length === 1 && attempts.length === 1 ? attempts[0].machine : null,
  }));
  const complete = dispatches.length > 0 && attempts.length === dispatches.length
    && attempts.every(a => a.execution_ms !== null && ['success', 'failed', 'timeout', 'cancelled'].includes(a.status));
  const requeued = row.status === 'queued' && (row.retried || dispatches.length > 0 || attempts.length > 0);
  const finished = complete && ['completed', 'failed', 'cancelled', 'timeout'].includes(row.status);
  const verified = complete && attempts.at(-1).status === 'success';
  return {
    id: row.id,
    slot: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(row.slot) && Number.isFinite(Date.parse(row.slot)) ? row.slot : null,
    status: row.status === 'completed' && !verified ? 'unconfirmed' : label(row.status),
    requeued,
    role: label(row.owner_role), executor_kind: label(row.executor_kind),
    owner, owner_source: !owner ? 'unknown' : snapshot ? 'snapshot' : 'current',
    queue_ms: elapsed(row.queued_at, dispatches[0]?.at),
    execution_ms: finished ? attempts.reduce((total, a) => total + a.execution_ms, 0) : null,
    dispatch_count: dispatches.length, dispatches, attempts,
  };
}

export async function recurringBoard(db) {
  const { rows } = await db.query(boardQuery);
  const plans = new Map();
  for (const row of rows) {
    const id = row.plan_id;
    if (!plans.has(id)) {
      plans.set(id, {
        id, title: row.title, cron_expression: row.cron_expression, next_run_at: row.next_run_at,
        owner: recurringOwner(id), runs: [],
      });
    }
    const plan = plans.get(id);
    if (row.id) plan.runs.push(instance(row, plan.owner));
  }
  return { plans: [...plans.values()] };
}
