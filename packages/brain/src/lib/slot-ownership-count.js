import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { codingHistorySql, poolHistorySql, noRuntimeWriter } from './coding-slot-history.js';
import pool from '../db.js';
import { deterministicScriptSql } from './code-script-policy.js';
import { TASK_TYPE_REGISTRY, TICK_DISPATCH_EXCLUDED, isExternalWorkerTask } from './task-type-registry.js';
import { TERMINAL_STATUSES } from './task-status-transitions.js';
import { tickTaskOwnershipSql } from './tick-task-ownership.js';
import { nativeAgentOwnerSql } from './native-agent-authority.js';

const ceceliaTask = `(tasks.payload->>'decomposition' IS NOT NULL
  OR tasks.payload->>'requires_cortex' = 'true')`;

export async function countCeceliaInProgress() {
  try {
    const result = await pool.query(`
      SELECT COUNT(*) FROM tasks
      WHERE status = 'in_progress'
      AND ${ceceliaTask}
    `);
    return parseInt(result.rows[0].count, 10);
  } catch {
    return 0;
  }
}

export function queryQueueCounts(db) {
  return db.query(`
      SELECT COUNT(*) AS count, COUNT(*) FILTER (
        WHERE ${tickTaskOwnershipSql('t', 1)}
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2'
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
          AND NOT ${nativeAgentOwnerSql('t.id')}
      ) AS eligible
      FROM tasks t WHERE t.status='queued'
    `, [[...TICK_DISPATCH_EXCLUDED]]);
}

export async function getQueueCounts() {
  try {
    const { rows: [row] } = await queryQueueCounts(pool);
    return { total: Number(row.count), eligible: Number(row.eligible ?? row.count) };
  } catch {
    return { total: 0, eligible: 0 };
  }
}

export async function getQueueDepth() {
  return (await getQueueCounts()).total;
}

export const MANAGED_EXIT_IDENTITY_SQL = `receipt->>'claimed_by'=tasks.claimed_by AND receipt->>'claimed_at'=tasks.claimed_at::text
      AND jsonb_typeof(receipt->'exit_code')='number'
      AND receipt->>'exit_code' ~ '^-?[1-9][0-9]*$'
      AND ((launch->>'schema_version'='fleet-coding-start/v1' AND launch->>'status' IN ('accepted','already_accepted'))
        OR ${workspaceInspectLaunchSql('tasks','r','launch')})
      AND launch->>'branch'=tasks.payload->>'branch'
      AND tasks.payload->>'base_repo' IN (launch->>'repo','https://github.com/' || (launch->>'repo'))
      AND launch->>'machine_id'='us-mac-m4' AND launch->>'account_id' ~ '^team[1-6]$'
      AND launch->>'task_id'=tasks.id::text AND launch->>'run_id'=r.run_id
      AND receipt @> jsonb_build_object('task_id', tasks.id, 'run_id', r.run_id, 'branch', launch->>'branch',
        'repo', launch->>'repo', 'machine_id', launch->>'machine_id', 'account_id', launch->>'account_id')`;

const managedExit = `((r.status='failed' AND r.ended_at IS NOT NULL AND r.error_message='managed_coding_worker_exited'
            AND receipt->'exit_code'=r.result->'exit_code')
        OR (r.status='running' AND r.ended_at IS NULL AND jsonb_typeof(tasks.result->'ship_candidate')='object'))
      AND ${MANAGED_EXIT_IDENTITY_SQL}`;

export const MANAGED_CODING_LIVE_SQL = `status = 'in_progress' AND task_type = 'codex_dev' AND executor_kind = 'external-worker'
  AND NOT EXISTS (
    SELECT 1 FROM task_runs r
    CROSS JOIN LATERAL (SELECT r.context->'coding_launch' AS launch, r.result->'managed_coding_exit' AS receipt) evidence
    WHERE r.task_id=tasks.id AND r.run_id=tasks.payload->>'current_run_id'
      AND ${managedExit}
  )`;

export async function countManagedCodingInProgress() {
  try {
    const result = await pool.query(`SELECT COUNT(*) FROM tasks WHERE ${MANAGED_CODING_LIVE_SQL}`);
    const count = result.rows[0]?.count;
    const running = typeof count === 'string' && /^\d+$/.test(count) ? Number(count) : count;
    return Number.isSafeInteger(running) && running >= 0 ? running : null;
  } catch {
    return null;
  }
}

const externalWorkerTypes = Object.keys(TASK_TYPE_REGISTRY).filter(task_type => isExternalWorkerTask({ task_type }));

const stoppedCoding = stale => `${managedExit}
  AND tasks.payload @> '{"work_kind":"coding_mutation","orchestrator":"codex-bridge"}'
  AND NOT (tasks.payload ?| ARRAY['headed_takeover','common_runner','commander_protocol'])
  AND tasks.payload->>'headed_manual' IS DISTINCT FROM 'true'
  AND tasks.payload->>'parallel_worker' IS DISTINCT FROM 'true'
  AND tasks.payload->>'branch' ~ '^cp-[a-zA-Z0-9._-]+$' AND btrim(r.run_id)<>''
  AND launch->>'repo' ~ '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$'
  AND tasks.payload->'current_run_id'=to_jsonb(r.run_id) AND launch->'run_id'=to_jsonb(r.run_id)
  AND (NOT (tasks.payload ? 'run_id') OR tasks.payload->'run_id'=to_jsonb(r.run_id))
  AND receipt->'claimed_by'=to_jsonb(tasks.claimed_by)
  AND receipt @> '{"retry_safe":false}' AND jsonb_typeof(receipt->'observed_at')='string'
  AND (NOT (receipt ?| ARRAY['schema_version','status'])
    OR receipt @> '{"schema_version":"fleet-coding-inspect/v1","status":"exited"}')
  AND (r.status='failed' AND r.ended_at BETWEEN r.started_at AND statement_timestamp()
    OR (r.status='running' AND candidate @> jsonb_build_object('task_id',tasks.id,'repo',launch->>'repo',
          'stage','candidate','pr_state','OPEN','merged',false)
      AND (NOT (candidate ? 'current_run_id') OR candidate->'current_run_id'=to_jsonb(r.run_id))
      AND (NOT (candidate ? 'run_id') OR candidate->'run_id'=to_jsonb(r.run_id))
      AND (NOT (candidate ? 'branch') OR candidate->'branch'=launch->'branch')))
  AND (l.task_id IS NULL OR l.released_at <= statement_timestamp())
  AND ${stale ? `NOT EXISTS (SELECT FROM task_runs other WHERE other.task_id=tasks.id AND other.id<>r.id
    AND (other.ended_at <= r.started_at AND other.status IN ('success','failed','timeout','cancelled')) IS NOT TRUE)` : poolHistorySql}
  AND NOT EXISTS (SELECT FROM device_locks WHERE locked_by=tasks.id::text)
  AND NOT EXISTS (SELECT FROM pg_locks lock
    WHERE lock.locktype='advisory' AND lock.objsubid=1 AND lock.granted
      AND lock.database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND lock.classid::bigint=((owner_key >> 32) & 4294967295) AND lock.objid::bigint=(owner_key & 4294967295))`;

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

// Only the monitor needs labels. Resolve them inside the baseline statement,
// keeping the scheduler's count and candidate queries free of display fields.
const runnerRows = `, (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', tasks.id, 'title', tasks.title, 'task_type', tasks.task_type, 'started_at', tasks.started_at,
    'account_id', tasks.payload->>'dispatched_account', 'model', tasks.payload->>'dispatched_model',
    'zone', CASE WHEN scoped.id IS NULL THEN 'cecelia' ELSE 'taskPool' END,
    'run_id', CASE WHEN (tasks.result#>>'{workflow_control,execution_stopped}') IS DISTINCT FROM 'true'
      AND (current_run.id IS NULL OR (current_run.task_id=tasks.id AND current_run.status='running'
        AND current_run.ended_at IS NULL AND current_run.result->'managed_coding_exit' IS NULL))
      THEN run_key END
  ) ORDER BY tasks.started_at NULLS LAST, tasks.id), '[]'::jsonb)
  FROM tasks LEFT JOIN scoped ON scoped.id=tasks.id
  CROSS JOIN LATERAL (SELECT COALESCE(tasks.payload->>'current_run_id', tasks.payload->>'run_id') AS run_key) binding
  LEFT JOIN task_runs current_run ON current_run.run_id=run_key
  WHERE tasks.status='in_progress' AND (scoped.id IS NOT NULL OR ${ceceliaTask})
    AND ($2::uuid[] IS NULL OR tasks.id=ANY($2::uuid[]))
) AS runners`;

// Baseline and exclusion candidates share one PostgreSQL snapshot. Revalidation may
// only retain that original exclusion set, never subtract newly appearing tasks.
function ownershipQuery({ stale = false, includeRunners = false } = {}) {
  const sameClaim = `l.source='claim' AND l.claimer=tasks.claimed_by
    AND l.claimed_at=tasks.claimed_at AND l.released_at IS NULL`;
  return `WITH scoped AS (
    SELECT tasks.id,
      jsonb_build_object('id',tasks.id,'executor_kind',tasks.executor_kind,'task_type',tasks.task_type,
        'claimer',tasks.claimed_by,'claim_epoch',tasks.claimed_at::text,
        'lease_source',l.source,'lease_claimer',l.claimer,'lease_epoch',l.claimed_at::text,
        'lease_until',l.lease_until::text,'released_at',l.released_at::text,
        'stopped',CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
          'run',r.run_id,${stale ? '' : "'history',history.versions,"}'task_version',tasks.xmin::text,'run_version',r.xmin::text,'lease_version',l.xmin::text,
          'deadline',envelope->>'deadline_at','cleanup',envelope->>'cleanup_deadline_at') END) AS identity,
      COALESCE(length(trim(tasks.claimed_by))>0 AND tasks.claimed_at IS NOT NULL
        AND NOT COALESCE(tasks.payload ? 'invocation',false)
        AND NOT ${nativeAgentOwnerSql('tasks.id')}
        AND CASE WHEN tasks.task_type='workflow_dispatch' AND tasks.payload->>'commander_protocol'='commander-v2'
          THEN ${stoppedCommander}
          WHEN tasks.task_type='codex_dev' AND tasks.executor_kind='external-worker' THEN ${stoppedCoding(stale)}
          ELSE (tasks.executor_kind='headed-session'
          AND (l.task_id IS NULL OR l.released_at IS NOT NULL OR (${sameClaim})))
          OR (tasks.executor_kind='external-worker' AND tasks.task_type=ANY($1::text[])
            AND (${sameClaim}) AND l.lease_until>clock_timestamp()) END,false) AS independent
    FROM tasks LEFT JOIN task_leases l ON l.task_id=tasks.id
    LEFT JOIN task_runs r ON r.task_id=tasks.id AND r.run_id=CASE
      WHEN tasks.task_type='workflow_dispatch' AND tasks.payload->>'commander_protocol'='commander-v2'
        THEN tasks.payload->>'run_id'
      WHEN tasks.task_type='codex_dev' AND tasks.executor_kind='external-worker' THEN tasks.payload->>'current_run_id' END
    CROSS JOIN LATERAL (SELECT tasks.result->'workflow_control' AS control,
      r.context->'coding_launch' AS launch,r.result->'managed_coding_exit' AS receipt,
      tasks.result->'ship_candidate' AS candidate,hashtextextended('headed_task_owner:' || tasks.id::text,0) AS owner_key,
      r.context->'commander_envelope' AS envelope,r.result->'delivery' AS delivery) proof
    ${stale ? '' : codingHistorySql}
    WHERE tasks.status='in_progress'
      AND ${stale ? "tasks.updated_at < NOW() - INTERVAL '2 hours'" : `tasks.payload->>'decomposition' IS NULL
      AND (tasks.payload->>'requires_cortex' IS NULL OR tasks.payload->>'requires_cortex'!='true')
      AND NOT ${deterministicScriptSql('tasks')}`}
      AND ($2::uuid[] IS NULL OR tasks.id=ANY($2::uuid[]))
  ) SELECT count(*) AS count,
    COALESCE(jsonb_agg(identity) FILTER (WHERE independent),'[]'::jsonb) AS independent_tasks
    ${includeRunners ? runnerRows : ''} FROM scoped`;
}

export async function runtimeOwners() {
  try {
    const { getActiveProcesses } = await import('../executor.js');
    const { getTaskLaunchIds } = await import('../drain.js');
    const processes = getActiveProcesses();
    if (!Array.isArray(processes)) throw Error('registry observation unavailable');
    return {
      ok: true,
      processes,
      ids: new Set([...processes.map(entry => entry.taskId), ...getTaskLaunchIds()]),
      runs: new Set(processes.map(entry => entry.runId)),
    };
  } catch {
    return { ok: false };
  }
}

/** Only proven independent ownership subtracts from the original per-Task baseline. */
async function observeOwnership(includeRunners) {
  const observedAt = Date.now();
  const before = await runtimeOwners();
  let baseline;
  try {
    baseline = (await pool.query(ownershipQuery({ includeRunners }), [externalWorkerTypes, null, TERMINAL_STATUSES])).rows[0];
    if (!baseline || !Number.isSafeInteger(Number(baseline.count)) || Number(baseline.count) < 0) {
      throw Error('automatic pool baseline unavailable');
    }
  } catch (cause) {
    throw new Error('automatic pool ownership observation unavailable', { cause });
  }
  const candidates = baseline.independent_tasks ?? [];
  const retained = { baseline, excluded: new Set(), live: new Map() };
  if (!before.ok || !Array.isArray(candidates) || candidates.length > Number(baseline.count)) return retained;
  try {
    const live = includeRunners ? matchingRuns(before, baseline.runners) : new Map();
    const ids = candidates.map(item => item.id);
    ids.push(...live.keys());
    if (!ids.length) return retained;
    const checked = (await pool.query(ownershipQuery({ includeRunners: live.size > 0 }), [externalWorkerTypes, ids, TERMINAL_STATUSES])).rows[0];
    if (!Array.isArray(checked?.independent_tasks)) return retained;
    const after = await runtimeOwners();
    if (!after.ok) return retained;
    const excluded = stableOwners(candidates, checked.independent_tasks, before, after, observedAt);
    if (live.size) {
      const confirmed = matchingRuns(after, checked.runners);
      for (const [id, run] of live) if (confirmed.get(id) !== run) live.delete(id);
    }
    return { baseline, excluded: new Set(excluded.map(item => item.id)), live };
  } catch {
    // The baseline is known, but independent ownership is not: retain every slot.
    return retained;
  }
}

function stableOwners(candidates, confirmed, before, after, observedAt) {
  const stable = new Set(confirmed.map(item => JSON.stringify(item)));
  return candidates.filter(item => stable.has(JSON.stringify(item))
    && (!item.stopped || item.task_type === 'codex_dev' || recoveryExpired(item.stopped, observedAt))
    && noRuntimeWriter(before, after, item.id, item.stopped?.run, item.stopped?.history));
}

export async function staleOwnership(db) {
  const observedAt = Date.now();
  const before = await runtimeOwners();
  const read = async ids => (await db.query(ownershipQuery({ stale: true }), [externalWorkerTypes, ids, TERMINAL_STATUSES])).rows[0];
  const { count, independent_tasks: candidates } = await read(null);
  const total = Number(count);
  if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(candidates) || candidates.length > total) {
    throw Error('invalid stale ownership evidence');
  }
  if (!candidates.length) return { total, owners: [] };
  try {
    const confirmed = await read(candidates.map(item => item.id));
    const after = await runtimeOwners();
    if (!before.ok || !after.ok) throw Error('runtime ownership unavailable');
    return { total, owners: stableOwners(candidates, confirmed.independent_tasks, before, after, observedAt) };
  } catch (error) {
    return { total, unresolved: candidates.length, error };
  }
}

function matchingRuns({ processes }, runners) {
  const alive = new Map(processes.filter(p => p.alive === true).map(p => [p.taskId, p.runId]));
  const matches = new Map();
  for (const { id, run_id } of runners) {
    if (run_id?.trim() && alive.get(id) === run_id) matches.set(id, run_id);
  }
  return matches;
}

export async function countAutoDispatchInProgress() {
  const { baseline, excluded } = await observeOwnership(false);
  return Number(baseline.count) - excluded.size;
}

export async function observeRunnerOwnership() {
  const { baseline, excluded, live } = await observeOwnership(true);
  const zones = { cecelia: [], taskPool: [] };
  for (const { zone, run_id: _runId, ...row } of baseline.runners) {
    if (!excluded.has(row.id)) zones[zone].push({ ...row, active: live.has(row.id) });
  }
  return zones;
}
