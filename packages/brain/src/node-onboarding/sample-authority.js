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
