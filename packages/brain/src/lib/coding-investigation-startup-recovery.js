import {isDeepStrictEqual} from 'node:util';
import {validateInput} from '../../scripts/native-agent/config.mjs';
import {investigationAccess} from '../../scripts/native-agent/investigation.mjs';
import {transaction} from '../execution-directory/store.js';
import {codingInvestigationReceipt} from './coding-investigation-relay.js';
import {investigationTransport} from './managed-investigation-transport.js';
import {nativeAgentAuthoritySql} from './native-agent-authority.js';
import {loadNativeAgentSettings} from './native-agent-settings.js';
import {BRAIN_LEASE_EXTEND_SECONDS,BRAIN_LEASE_MARGIN_SECONDS} from './task-lease.js';

function isExpiredInvestigation(task,receipt,now,profile) {
  const binding=task.result.native_agent;
  const {host,investigation,request}=binding;
  try { validateInput(request); } catch { return false; }
  const issued=Date.parse(binding.dispatch_issued_at);
  const minted=request.deadline_ms-request.timeout_ms;
  return request.action==='start' && request.access===investigationAccess && request.tenant==='default'
    && request.tenant===(task.tenant_id??'default') && request.account_ref===profile.default_account_ref
    && request.department==='coding-investigation' && request.role==='research'
    && request.model===profile.default_model && request.thinking===profile.default_thinking
    && request.timeout_ms===profile.default_timeout_sec*1000 && Number.isSafeInteger(request.deadline_ms)
    && task.run_started_at.getTime()<=minted && minted<=issued && issued<request.deadline_ms && request.deadline_ms<=now
    && host?.machine_id==='us-mac-m4' && host.transport===investigationTransport && /^[a-f0-9]{64}$/.test(host.bundle_sha256)
    && receipt?.coding_investigation && !receipt.child_id && receipt.receipt_id===investigation.receipt_id
    && receipt.source_id===investigation.source_id && receipt.receipt_id===task.payload.routing_receipt_id
    && isDeepStrictEqual(receipt.coding_investigation,investigation.origin)
    && isDeepStrictEqual(receipt.coding_investigation,task.payload.coding_investigation);
}

// 历史通用调度错误只恢复 Task 的观察状态。TaskRun、冻结请求和原宿主由既有收割器继续核验。
export async function recoverInterruptedInvestigations(pool,now) {
  await transaction(pool,async db=>{
    const {rows}=await db.query(`
      SELECT tasks.*, run.started_at AS run_started_at FROM tasks
      JOIN task_runs run ON run.task_id=tasks.id AND run.run_id=tasks.payload->>'run_id'
      JOIN task_leases lease ON lease.task_id=tasks.id
      WHERE tasks.task_type='research' AND tasks.executor_kind='external-worker'
        AND ((tasks.status='queued' AND tasks.error_message='requeued after brain restart') OR
          (tasks.status='failed' AND tasks.error_message='native_agent_control_owned' AND EXISTS (
            SELECT 1 FROM dispatch_events d WHERE d.task_id=tasks.id AND d.event_type='failed_dispatch'
              AND d.reason='dispatch_exception' AND d.created_at>=date_trunc('milliseconds',tasks.updated_at)
              AND d.created_at<tasks.updated_at+interval '1 second')))
        AND tasks.payload->'watchdog_retry_count' IN ('1'::jsonb,'2'::jsonb)
        AND tasks.payload->>'current_run_id' ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        AND tasks.payload->>'provider'='native-agent' AND tasks.payload->>'native_agent_run_id'=run.run_id
        AND tasks.claimed_by IS NULL AND tasks.claimed_at IS NULL AND tasks.completed_at IS NULL
        AND tasks.blocked_reason IS NULL AND tasks.reviewed_by IS NULL AND tasks.pr_url IS NULL AND tasks.artifact_ref IS NULL
        AND COALESCE(tasks.status_history,'[]')='[]' AND (tasks.result-'native_agent')='{}'
        AND NOT (tasks.payload ?| ARRAY['headed_takeover','owner_decision','device_serial','handoff'])
        AND COALESCE(tasks.payload->>'headed_manual','false')='false'
        AND ${nativeAgentAuthoritySql()}
        AND run.status='running' AND run.ended_at IS NULL AND run.result='{}' AND run.error_message IS NULL
        AND run.context#>'{native_agent,resource_bound}'='false'
        AND run.context#>>'{native_agent,account_ref}'=tasks.result#>>'{native_agent,request,account_ref}'
        AND run.context#>'{native_agent,investigation}'=tasks.result#>'{native_agent,investigation}'
        AND run.context#>>'{native_agent,input_digest}'=tasks.result#>>'{native_agent,investigation,input_digest}'
        AND tasks.result#>'{native_agent,cancel_requested}'='false'
        AND tasks.result#>'{native_agent,device_locks}'='[]'
        AND tasks.result#>'{native_agent,resources}'='{"device_serial":null,"requested_device":null}'
        AND NOT ((tasks.result->'native_agent') ?| ARRAY['receipt','frozen','actual_cli_model','needs_review'])
        AND NOT EXISTS (SELECT 1 FROM task_runs other WHERE other.task_id=tasks.id AND other.id<>run.id
          AND (other.ended_at IS NULL OR other.started_at>=run.started_at OR other.ended_at>run.started_at))
        AND NOT EXISTS (SELECT 1 FROM tasks child WHERE child.parent_task_id=tasks.id)
        AND NOT EXISTS (SELECT 1 FROM device_locks device WHERE device.locked_by=tasks.id::text)
        AND NOT EXISTS (SELECT 1 FROM action_receipts effect WHERE effect.action_id IN (tasks.id,run.id)
          OR effect.action_id::text=run.run_id)
        AND NOT EXISTS (SELECT 1 FROM pending_actions decision WHERE decision.params->>'task_id'=tasks.id::text
          OR decision.context->>'task_id'=tasks.id::text OR decision.signature='owner-decision:'||tasks.id::text
          OR decision.params->>'run_id'=run.run_id OR decision.context->>'run_id'=run.run_id)
        AND lease.source='brain' AND lease.claimer IS NULL AND lease.on_expire='auto'
        AND lease.released_at IS NULL AND lease.release_reason IS NULL AND lease.heartbeat_at IS NULL
        AND lease.heartbeat_count=0 AND lease.requeue_count=0
        AND to_jsonb((lease.lease_seconds::bigint-$1)*1000)=tasks.result#>'{native_agent,request,timeout_ms}'
        AND lease.claimed_at BETWEEN run.started_at AND tasks.updated_at
        AND EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=tasks.id
          AND e.created_at BETWEEN lease.claimed_at AND tasks.updated_at
          AND e.event_type='native_agent_observation_unknown' AND e.payload=jsonb_build_object(
            'run_id',run.run_id,'reason','native_agent_transport_unconfirmed',
            'action',CASE WHEN lease.claimed_at=run.started_at THEN 'start' ELSE 'inspect' END))
        AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=tasks.id AND e.created_at>=run.started_at
          AND ((e.event_type='native_agent_observation_unknown' AND e.payload->>'action' IN ('start','inspect')
            AND e.payload=jsonb_build_object('run_id',run.run_id,'reason','native_agent_transport_unconfirmed','action',e.payload->>'action'))
            OR (e.event_type='native_agent_lease_retained_unsettled' AND e.payload='{"source":"brain"}')) IS NOT TRUE)
        -- 旧事件没有 run_id。用同代 Brain 租约、实际续留次数及首尾时间核对全部事件。
        AND (SELECT count(*)=lease.extend_count AND count(DISTINCT e.created_at)=count(*)
          AND ((count(*)=0 AND lease.lease_until=lease.claimed_at+lease.lease_seconds*interval '1 second') OR (
            lease.lease_until>=lease.claimed_at+(lease.lease_seconds+lease.extend_count::bigint*$2)*interval '1 second'
            AND min(e.created_at)>=GREATEST(tasks.updated_at,lease.claimed_at+lease.lease_seconds*interval '1 second')
            AND max(e.created_at) BETWEEN lease.lease_until-$2*interval '1 second' AND lease.lease_until
            AND bool_and(e.created_at>=lease.claimed_at+(lease.lease_seconds+(e.ordinal-1)*$2)*interval '1 second')))
          FROM (SELECT ev.created_at,row_number() OVER (ORDER BY ev.created_at,ev.id) AS ordinal
            FROM task_events ev WHERE ev.task_id=tasks.id AND ev.created_at>=run.started_at
              AND ev.event_type='native_agent_lease_retained_unsettled') e)
      FOR UPDATE OF tasks, run, lease SKIP LOCKED`,[BRAIN_LEASE_MARGIN_SECONDS,BRAIN_LEASE_EXTEND_SECONDS]);
    if (!rows.length) return;
    const profile=loadNativeAgentSettings({});
    for (const task of rows) {
      const receipt=await codingInvestigationReceipt(db,task);
      if (!isExpiredInvestigation(task,receipt,now,profile)) continue;
      await db.query("UPDATE tasks SET status='in_progress',error_message=NULL,updated_at=NOW() WHERE id=$1",[task.id]);
      await db.query(`INSERT INTO task_events(task_id,event_type,payload)
        VALUES($1,'native_agent_startup_recovered',$2)`,[task.id,{run_id:task.payload.run_id,previous_status:task.status,previous_error:task.error_message}]);
    }
  });
}
