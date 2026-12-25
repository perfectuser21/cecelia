import pool from '../db.js';
import { deterministicScriptSql } from './code-script-policy.js';
import { CODEX_SLOT_TASK_TYPES, TASK_TYPE_REGISTRY, TICK_DISPATCH_EXCLUDED, isExternalWorkerTask } from './task-type-registry.js';
import { TERMINAL_STATUSES } from './task-status-transitions.js';
import { tickTaskOwnershipSql } from './tick-task-ownership.js';
import { nativeAgentOwnerSql } from './native-agent-authority.js';

export async function countCeceliaInProgress() {
  try {
    const result = await pool.query(`
      SELECT COUNT(*) FROM tasks
      WHERE status = 'in_progress'
      AND (payload->>'decomposition' IS NOT NULL
           OR payload->>'requires_cortex' = 'true')
    `);
    return parseInt(result.rows[0].count, 10);
  } catch {
    return 0;
  }
}

export async function getQueueCounts() {
  try {
    const { rows: [row] } = await pool.query(`
      SELECT COUNT(*) AS count, COUNT(*) FILTER (
        WHERE ${tickTaskOwnershipSql('t', 1)}
          AND t.payload->'registered_qa_author' IS NULL
          AND COALESCE(t.payload->>'coding_workflow', '') NOT IN ('true', 't')
          AND COALESCE(t.payload->>'harness_mode', '') NOT IN ('true', 't')
          AND t.payload->'kernel_continuation' IS DISTINCT FROM 'true'::jsonb
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2'
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
          AND NOT ${nativeAgentOwnerSql('t.id')}
      ) AS eligible
      FROM tasks t WHERE t.status='queued'
    `, [[...TICK_DISPATCH_EXCLUDED]]);
    return { total: Number(row.count), eligible: Number(row.eligible ?? row.count) };
  } catch {
    return { total: 0, eligible: 0 };
  }
}

export async function getQueueDepth() {
  return (await getQueueCounts()).total;
}

export async function countCodexInProgress() {
  try {
    const result = await pool.query(
      `SELECT COUNT(*) FROM tasks WHERE status = 'in_progress'
       AND (task_type = ANY($1::text[]) OR payload->>'executor' = 'codex')`,
      [[...CODEX_SLOT_TASK_TYPES]],
    );
    return parseInt(result.rows[0].count, 10);
  } catch {
    return 0;
  }
}

export const MANAGED_CODING_LIVE_SQL = "status = 'in_progress' AND task_type = 'codex_dev' AND executor_kind = 'external-worker'";

export async function countManagedCodingInProgress() {
  try {
    const result = await pool.query(`SELECT COUNT(*) FROM tasks WHERE ${MANAGED_CODING_LIVE_SQL}`);
    const count = result.rows[0]?.count;
    const running = Number(count);
    return count != null && count !== '' && Number.isSafeInteger(running) && running >= 0 ? running : null;
  } catch {
    return null;
  }
}

const externalWorkerTypes = Object.keys(TASK_TYPE_REGISTRY).filter(task_type => isExternalWorkerTask({ task_type }));

const stoppedCommander = `tasks.executor_kind='openclaw-agent' AND tasks.claimed_by='workflow-commander-v2'
  AND NOT (tasks.result ? 'workflow_common_runner')
  AND (NOT (tasks.payload ? 'current_run_id') OR tasks.payload->>'current_run_id'=r.run_id)
  AND (l.task_id IS NULL OR l.released_at IS NOT NULL)
  AND control @> '{"phase":"blocked","launch_state":"sent","execution_stopped":true}'::jsonb
  AND control->>'resume_condition' IN ('recovery_budget_exhausted','no_compatible_verified_fallback')
  AND control#>>'{verification,verdict}' IN ('FAIL','INCONCLUSIVE')
  AND control->'envelope'=envelope AND control->'delivery'=delivery AND tasks.result->'delivery'=delivery
  AND delivery#>'{cleanup,completed}'='true'::jsonb
  AND r.context->>'source'='workflow-commander-v2' AND r.ended_at BETWEEN r.started_at AND statement_timestamp()
  AND r.run_id ~ '^wfd-[a-f0-9-]+$' AND envelope->>'run_id'=r.run_id
  AND envelope->>'protocol'='commander-v2' AND envelope->>'task_id'=tasks.id::text
  AND envelope->'workflow_key'=tasks.payload->'workflow_key' AND envelope->'input'=tasks.payload->'workflow_input'
  AND envelope#>>'{definition,snapshot_sha256}' ~ '^[a-f0-9]{64}$'
  AND envelope#>'{definition,snapshot_sha256}'=tasks.payload#>'{workflow_definition,snapshot_sha256}'
  AND envelope->>'input_sha256' ~ '^[a-f0-9]{64}$'
  AND (envelope->'attempt')::text ~ '^[1-9][0-9]*$' AND envelope->'owner_epoch'=envelope->'attempt'
  AND delivery->'protocol'=envelope->'protocol' AND delivery->'task_id'=envelope->'task_id'
  AND delivery->'run_id'=envelope->'run_id' AND delivery->'attempt'=envelope->'attempt'
  AND delivery->'owner_epoch'=envelope->'owner_epoch' AND delivery->'input_sha256'=envelope->'input_sha256'
  AND delivery->'definition'=envelope->'definition' AND delivery->'input'=envelope->'input'
  AND ((delivery->>'status'='completed' AND r.status='success' AND control#>>'{failure,reason}'='verification_failed')
    OR (delivery->>'status' IN ('failed','blocked') AND r.status='failed' AND control#>>'{failure,reason}'='execution_failed'))
  AND NOT EXISTS (SELECT FROM task_runs other WHERE other.task_id=tasks.id AND other.id<>r.id
    AND (other.ended_at IS NULL OR other.ended_at>r.started_at OR other.status IS NULL
      OR other.status NOT IN ('success','failed','timeout','cancelled')))
  AND NOT EXISTS (
    SELECT FROM tasks child WHERE child.parent_task_id=tasks.id
      AND ((child.status=ANY($3::text[])) IS NOT TRUE
        OR EXISTS (SELECT FROM task_runs cr WHERE cr.task_id=child.id
          AND (cr.ended_at BETWEEN cr.started_at AND statement_timestamp()
            AND cr.status IN ('success','failed','timeout','cancelled')) IS NOT TRUE)))
  AND NOT EXISTS (SELECT FROM device_locks WHERE locked_by=tasks.id::text)`;

function recoveryExpired({ deadline, cleanup }, observedAt) {
  const end = Date.parse(deadline), final = Date.parse(cleanup);
  return end <= final && final <= observedAt
    && new Date(end).toISOString() === deadline && new Date(final).toISOString() === cleanup;
}

// Baseline and exclusion candidates share one PostgreSQL snapshot. Revalidation may
// only retain that original exclusion set, never subtract newly appearing tasks.
function ownershipQuery() {
  const sameClaim = `l.source='claim' AND l.claimer=tasks.claimed_by
    AND l.claimed_at=tasks.claimed_at AND l.released_at IS NULL`;
  return `WITH scoped AS (
    SELECT tasks.id,
      jsonb_build_object('id',tasks.id,'executor_kind',tasks.executor_kind,'task_type',tasks.task_type,
        'claimer',tasks.claimed_by,'claim_epoch',tasks.claimed_at::text,
        'lease_source',l.source,'lease_claimer',l.claimer,'lease_epoch',l.claimed_at::text,
        'lease_until',l.lease_until::text,'released_at',l.released_at::text,
        'stopped',CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
          'run',r.run_id,'task_version',tasks.xmin::text,'run_version',r.xmin::text,'lease_version',l.xmin::text,
          'deadline',envelope->>'deadline_at','cleanup',envelope->>'cleanup_deadline_at') END) AS identity,
      COALESCE(length(trim(tasks.claimed_by))>0 AND tasks.claimed_at IS NOT NULL
        AND NOT COALESCE(tasks.payload ? 'invocation',false)
        AND NOT ${nativeAgentOwnerSql('tasks.id')}
        AND CASE WHEN tasks.task_type='workflow_dispatch' AND tasks.payload->>'commander_protocol'='commander-v2'
          THEN ${stoppedCommander}
          ELSE (tasks.executor_kind='headed-session'
          AND (l.task_id IS NULL OR l.released_at IS NOT NULL OR (${sameClaim})))
          OR (tasks.executor_kind='external-worker' AND tasks.task_type=ANY($1::text[])
            AND (${sameClaim}) AND l.lease_until>clock_timestamp()) END,false) AS independent
    FROM tasks LEFT JOIN task_leases l ON l.task_id=tasks.id
    LEFT JOIN task_runs r ON tasks.task_type='workflow_dispatch' AND tasks.payload->>'commander_protocol'='commander-v2'
      AND r.task_id=tasks.id AND r.run_id=tasks.payload->>'run_id'
    CROSS JOIN LATERAL (SELECT tasks.result->'workflow_control' AS control,
      r.context->'commander_envelope' AS envelope,r.result->'delivery' AS delivery) proof
    WHERE tasks.status='in_progress'
      AND tasks.payload->>'decomposition' IS NULL
      AND (tasks.payload->>'requires_cortex' IS NULL OR tasks.payload->>'requires_cortex'!='true')
      AND NOT ${deterministicScriptSql('tasks')}
      AND ($2::uuid[] IS NULL OR tasks.id=ANY($2::uuid[]))
  ) SELECT count(*) AS count,
    COALESCE(jsonb_agg(identity) FILTER (WHERE independent),'[]'::jsonb) AS independent_tasks FROM scoped`;
}

async function runtimeOwners() {
  try {
    const { getActiveProcesses } = await import('../executor.js');
    const { getTaskLaunchIds } = await import('../drain.js');
    const processes = getActiveProcesses();
    if (!Array.isArray(processes)) throw Error('registry observation unavailable');
    return {
      ok: true,
      ids: new Set([...processes.map(entry => entry.taskId), ...getTaskLaunchIds()]),
      runs: new Set(processes.map(entry => entry.runId)),
    };
  } catch {
    return { ok: false };
  }
}

/** Only proven independent ownership subtracts from the original per-Task baseline. */
export async function countAutoDispatchInProgress() {
  const observedAt = Date.now();
  const before = await runtimeOwners();
  let baseline;
  try {
    baseline = (await pool.query(ownershipQuery(), [externalWorkerTypes, null, TERMINAL_STATUSES])).rows[0];
    if (!baseline || !Number.isSafeInteger(Number(baseline.count)) || Number(baseline.count) < 0) {
      throw Error('automatic pool baseline unavailable');
    }
  } catch (cause) {
    throw new Error('automatic pool ownership observation unavailable', { cause });
  }
  const used = Number(baseline.count);
  const candidates = baseline.independent_tasks ?? [];
  if (!before.ok || !Array.isArray(candidates) || candidates.length > used || candidates.length === 0) return used;
  try {
    const ids = candidates.map(item => item.id);
    const checked = (await pool.query(ownershipQuery(), [externalWorkerTypes, ids, TERMINAL_STATUSES])).rows[0];
    if (!Array.isArray(checked?.independent_tasks)) return used;
    const after = await runtimeOwners();
    if (!after.ok) return used;
    const stable = new Set(checked.independent_tasks.map(item => JSON.stringify(item)));
    const excluded = candidates.filter(item => stable.has(JSON.stringify(item))
      && (!item.stopped || (recoveryExpired(item.stopped, observedAt)
        && !before.runs.has(item.stopped.run) && !after.runs.has(item.stopped.run)))
      && !before.ids.has(item.id) && !after.ids.has(item.id)).length;
    return used - excluded;
  } catch {
    // The baseline is known, but independent ownership is not: retain every slot.
    return used;
  }
}
