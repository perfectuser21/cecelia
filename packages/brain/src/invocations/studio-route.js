import { isDeepStrictEqual as equal } from 'node:util';

// 无活跃 KR 时只扩大候选查询。路由收据、原受理事件和冻结发布在认领前另行核对。
export const studioParentSql = `(t.task_type='research' AND t.parent_task_id IS NULL AND t.trigger_source='api'
  AND (t.tenant_id IS NULL OR t.tenant_id='default')
  AND t.payload->>'tenant_id'='default' AND t.payload->'invocation_activity' IS NULL
  AND t.payload#>>'{invocation,envelope,mode}'='released'
  AND t.payload#>>'{invocation,envelope,tenant_id}'='default'
  AND t.payload#>'{invocation,envelope,verifier}' IS NOT NULL
  AND t.payload#>'{invocation,dispatch}' IS NULL)`;

export function sameStudioParent(selected, task) {
  const p = task.payload;
  return task.id === selected.id && task.task_type === 'research'
    && task.trigger_source === 'api' && task.parent_task_id == null
    && (task.tenant_id === null || task.tenant_id === 'default')
    && p?.tenant_id === 'default' && p.work_kind === 'research' && !Object.hasOwn(p, 'invocation_activity')
    && p.routing_receipt_id === selected.payload.routing_receipt_id
    && equal(p.invocation, selected.payload.invocation);
}

// null 保持其他任务原路由。疑似管理任务缺少服务端证明时不能改走普通研究入口。
export async function studioParentAdmission(db, task) {
  const inv = task.payload?.invocation;
  if (task.task_type !== 'research' || !inv) return null;
  const { isStudioInvocation, matchesInvocationRelease } = await import('./resolve.js');
  const e = inv.envelope;
  if (!isStudioInvocation(e)) return null;
  if (task.coding_investigation_selected || task.payload.tenant_id !== 'default' || task.payload.work_kind !== 'research'
    || Object.hasOwn(task.payload, 'invocation_activity') || Object.hasOwn(inv, 'dispatch')
    || inv.tenant_id !== e.tenant_id || inv.mode !== e.mode || inv.protocol !== 'invocation-request-v1'
    || inv.runner !== 'shared-activity-runner' || !inv.request_key || !equal(e.target, inv.target)
    || inv.input_sha256 !== e.input_sha256) return false;
  const {assertSkillEnvelope} = await import('../orchestrator/skill-activity-adapter.js');
  try { assertSkillEnvelope(e); } catch { return false; }
  const {rows:[record]} = await db.query(`
    SELECT r.source,r.source_id,r.work_kind,r.canonical_task_type,a.payload AS accepted,to_jsonb(v) AS release
      FROM tasks t
      JOIN work_routing_receipts r ON r.task_id=t.id AND r.id::text=t.payload->>'routing_receipt_id'
      JOIN task_events a ON a.task_id=t.id AND a.event_type='invocation_accepted'
      JOIN release_versions v ON v.id::text=t.payload#>>'{invocation,envelope,release_id}'
     WHERE t.id=$1 AND t.status='queued' AND ${studioParentSql}
       AND t.payload->'invocation'=$2::jsonb AND t.payload->>'routing_receipt_id'=$3
     ORDER BY a.created_at LIMIT 1`, [task.id, JSON.stringify(inv), task.payload.routing_receipt_id]);
  return record?.source === 'api' && record.source_id === 'invocation:default:' + inv.request_key
    && record.work_kind === 'research' && record.canonical_task_type === 'research'
    && equal(record.accepted, {actor:inv.operator, tenant_id:inv.tenant_id, target:inv.target,
      input_sha256:inv.input_sha256, envelope_sha256:e.envelope_sha256})
    && record.release?.id === e.release_id && matchesInvocationRelease(record.release, e);
}
