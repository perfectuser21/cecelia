// 只在进程内从采集调度器传给路由写入器，外部 JSON 不能提供 Symbol。
export const sampleAuthority = Symbol('node-sample');
export const PROBE_INTERVAL_MS = 120_000;

export const verifiedEnrollmentSql = `
  FROM tasks enrollment
  JOIN work_routing_receipts origin ON origin.task_id = enrollment.id
    AND origin.id::text = enrollment.payload->>'routing_receipt_id'
    AND origin.source = 'api' AND origin.canonical_task_type = 'script_run'
    AND origin.source_id = 'node-onboarding:' || (enrollment.payload#>>'{node_onboarding,id}')
      || ':enroll:' || (enrollment.payload#>>'{node_onboarding,attempt}')
  WHERE enrollment.status IN ('completed','completed_no_pr')
    AND enrollment.task_type = 'script_run' AND enrollment.executor_kind = 'script'
    AND enrollment.trigger_source = 'node_onboarding'
    AND enrollment.payload->'node_onboarding' @> '{"mode":"enroll","reconciled":true}'::jsonb`;

function settledRetrySql(alias) {
  const payload = `${alias}.payload`;
  const attempt = `${payload}#>'{script_attempts,0}'`;
  return `(${payload}->'host_id' = ${payload}->'host'
    AND ${payload}->'script_attempts' = jsonb_build_array(${attempt})
    AND ${attempt}->'attempt' = '1'::jsonb
    AND (${payload}->'script_run_id' = 'null'::jsonb OR
      (${alias}.status = 'in_progress' AND ${payload}->>'script_run_id' = 'script-' || ${alias}.id || '-a2'))
    AND EXISTS (
      SELECT 1 FROM task_runs failed
      JOIN task_events retry ON retry.task_id = failed.task_id AND retry.payload->>'run_id' = failed.run_id
      WHERE failed.task_id = ${alias}.id AND failed.run_id = 'script-' || ${alias}.id || '-a1'
        AND failed.run_id = ${attempt}->>'run_id'
        AND failed.status IN ('failed','timeout') AND failed.ended_at IS NOT NULL
        AND retry.event_type = 'script_attempt_failed' AND retry.payload->'will_retry' = 'true'::jsonb
        AND retry.payload->'exit' = ${attempt}->'exit_code'
        AND retry.payload->'timed_out' = ${attempt}->'timed_out'
        AND retry.payload->'next_run_at' = ${payload}->'next_run_at'
    ))`;
}

export function verifiedSampleSql(alias) {
  if (!/^[a-z_]+$/.test(alias)) throw new Error('unsafe table alias');
  const payload = `${alias}.payload`;
  const lifetime = `(interval '${PROBE_INTERVAL_MS} milliseconds' + CASE WHEN ${alias}.status = 'in_progress'
    THEN interval '240 seconds' ELSE interval '0 seconds' END)`;
  return `(${alias}.trigger_source = 'node_onboarding' AND ${alias}.executor_kind = 'script'
    AND ${payload}#>>'{node_onboarding,mode}' = 'sample'
    AND EXISTS (
      SELECT 1 FROM work_routing_receipts sample
      JOIN system_registry machine ON machine.id::text = ${payload}#>>'{node_onboarding,id}'
      WHERE sample.task_id = ${alias}.id AND sample.id::text = ${payload}->>'routing_receipt_id'
        AND sample.source = 'api' AND sample.canonical_task_type = 'script_run'
        AND sample.source_id = 'node-onboarding:' || machine.id::text || ':sample:'
          || (${payload}#>>'{node_onboarding,attempt}')
        AND sample.created_at BETWEEN statement_timestamp() - ${lifetime} AND statement_timestamp()
        AND ${payload}#>'{node_onboarding,attempt}' BETWEEN
          to_jsonb(extract(epoch FROM statement_timestamp() - ${lifetime}) * 1000)
          AND to_jsonb(extract(epoch FROM statement_timestamp()) * 1000)
        AND sample.evidence#>'{node_sample,payload}' = CASE
          WHEN ${payload} ? 'script_attempts' AND ${settledRetrySql(alias)}
            THEN ${payload} - ARRAY['routing_receipt_id','host_id','script_run_id','script_attempts','next_run_at']
          WHEN ${alias}.status = 'in_progress' THEN ${payload} - ARRAY['routing_receipt_id','host_id','script_run_id']
          ELSE ${payload} - 'routing_receipt_id' END
        AND machine.type = 'machine' AND machine.status = 'active'
        AND machine.name = ${payload}#>>'{node_onboarding,request,name}'
        AND machine.metadata#>>'{onboarding,state}' = 'managed'
        AND machine.metadata#>>'{onboarding,id}' = machine.id::text
        AND EXISTS (SELECT 1 ${verifiedEnrollmentSql}
          AND enrollment.id::text = machine.metadata#>>'{onboarding,task_id}'
          AND enrollment.id = CASE WHEN sample.evidence#>>'{node_sample,enroll_id}'
            ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            THEN (sample.evidence#>>'{node_sample,enroll_id}')::uuid END
          AND enrollment.xmin::text = sample.evidence#>>'{node_sample,enroll_version}'
          AND enrollment.payload#>>'{node_onboarding,id}' = machine.id::text)
    ))`;
}
