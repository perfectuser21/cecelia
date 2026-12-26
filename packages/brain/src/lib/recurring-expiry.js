const ATTEMPTS_SQL = `jsonb_array_elements(CASE WHEN jsonb_typeof(t.payload->'script_attempts') = 'array'
         THEN t.payload->'script_attempts' ELSE '[]'::jsonb END)`;

const LAST_ATTEMPT_SQL = `(
  SELECT a.item
    FROM ${ATTEMPTS_SQL} WITH ORDINALITY AS a(item, n)
   WHERE jsonb_typeof(a.item->'run_id') = 'string' AND btrim(a.item->>'run_id') <> ''
   ORDER BY a.n DESC LIMIT 1
)`;

export const SCRIPT_ATTEMPT_SQL = `(${LAST_ATTEMPT_SQL} IS NOT NULL)`;

export const EXPIRE_RECURRING_SQL = `
  WITH cand AS (
    SELECT DISTINCT ON (t.title) t.id, t.xmin AS observed, ${LAST_ATTEMPT_SQL} AS attempt
      FROM tasks t
     WHERE t.trigger_source = 'recurring'
       AND t.status IN ('queued', 'paused')
       AND t.claimed_by IS NULL
       AND t.payload->>'script_run_id' IS NULL
       AND (CASE WHEN t.payload->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                 THEN (t.payload->>'expires_at')::timestamptz END) <= $1::timestamptz
       AND NOT EXISTS (
         SELECT 1 FROM task_runs r
          WHERE r.task_id = t.id AND r.status = 'running' AND r.ended_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM ${ATTEMPTS_SQL} AS a(item)
               WHERE t.task_type = 'script_run' AND a.item->'run_id' = to_jsonb(r.run_id)
                 AND jsonb_typeof(a.item->'error') = 'string' AND btrim(a.item->>'error') <> ''
                 AND a.item->>'ended_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
                 AND (a.item->'timed_out' = 'true'::jsonb OR
                      (jsonb_typeof(a.item->'exit_code') = 'number' AND a.item->'exit_code' <> '0'::jsonb))
            )
       )
       AND NOT EXISTS (SELECT 1 FROM capacity_reservations c WHERE c.task_id = t.id AND c.owner_kind = 'script'
                       AND c.status IN ('reserved', 'launching', 'running'))
       AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.title = t.title AND c.status IN ('cancelled', 'canceled'))
     ORDER BY t.title, t.created_at, t.id
  ), expiry AS (
    SELECT cand.*,
           CASE WHEN attempt IS NOT NULL OR EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = cand.id)
                OR EXISTS (SELECT 1 FROM dispatch_events d WHERE d.task_id = cand.id AND d.event_type = 'dispatched')
                THEN 'attempted_expired' ELSE 'unclaimed_expired' END AS reason
      FROM cand
  )
  UPDATE tasks
     SET status = 'cancelled',
         blocked_reason = expiry.reason,
         error_message = COALESCE(NULLIF(tasks.error_message, ''), NULLIF(expiry.attempt->>'error', ''),
           (SELECT NULLIF(r.error_message, '') FROM task_runs r
             WHERE r.task_id = tasks.id AND r.status IN ('failed', 'timeout')
             ORDER BY r.started_at DESC, r.id DESC LIMIT 1), expiry.reason),
         status_history = COALESCE(tasks.status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object('from', tasks.status, 'to', 'cancelled', 'changed_at', NOW(), 'source', 'recurring_' || expiry.reason)
         ),
         updated_at = NOW()
    FROM expiry
   WHERE tasks.id = expiry.id AND tasks.xmin = expiry.observed
   RETURNING tasks.id, tasks.title, tasks.blocked_reason`;
