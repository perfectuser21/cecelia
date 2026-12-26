import { nativeAgentOwnerSql } from './native-agent-authority.js';

export function projectOccupantSql(alias) {
  return `(${alias}.status = 'in_progress' OR (${alias}.status = 'queued' AND ${alias}.claimed_by IS NOT NULL))`;
}

export function exitCheckIdOrNullSql(alias) {
  return `CASE WHEN ${alias}.task_type='codex_dev' AND ${alias}.payload->>'current_run_id' IS NOT NULL THEN ${alias}.id END`;
}

async function projectWritersIdle(db, ids) {
  const { rows: [state] } = await db.query(`
    WITH owner_keys AS (
      SELECT hashtextextended('headed_task_owner:' || id::text, 0) AS key
      FROM unnest($1::uuid[]) AS peers(id)
    )
    SELECT NOT EXISTS (
      SELECT FROM pg_locks l JOIN owner_keys k
        ON l.classid::bigint = ((k.key >> 32) & 4294967295)
        AND l.objid::bigint = (k.key & 4294967295)
      WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted
        AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
    ) AS idle`, [ids]);
  return state?.idle === true;
}

export async function allPeersExited(db, ids, lock) {
  if (!ids.length) return true;
  if (ids.some(id => !id)) return false;
  if (!await projectWritersIdle(db, ids) || !await verifyExits(db, ids, lock)) return false;
  if (!lock) return projectWritersIdle(db, ids);

  const { rows } = await db.query(`
    SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || id::text, 0)) AS acquired
    FROM unnest($1::uuid[]) AS peers(id)
    WHERE current_setting('transaction_isolation')='read committed'`, [ids]);
  if (rows.length !== ids.length || rows.some(row => row.acquired !== true)) return false;
  return verifyExits(db, ids, lock);
}

async function verifyExits(db, ids, lock) {
  const { MANAGED_EXIT_IDENTITY_SQL, runtimeOwners } = await import('./slot-ownership-count.js');
  const before = await runtimeOwners();
  if (!before.ok) return false;
  const { rows } = await db.query(`
    SELECT tasks.id, r.run_id
    FROM tasks JOIN task_runs r ON r.task_id=tasks.id AND r.run_id=tasks.payload->>'current_run_id'
    CROSS JOIN LATERAL (SELECT r.context->'coding_launch' AS launch, r.result->'managed_coding_exit' AS receipt,
      tasks.result->'ship_candidate' AS candidate) evidence
    WHERE tasks.id=ANY($1::uuid[]) AND tasks.status='in_progress' AND tasks.task_type='codex_dev'
      AND tasks.executor_kind='external-worker' AND btrim(tasks.claimed_by)<>''
      AND r.status='running' AND r.ended_at IS NULL AND ${MANAGED_EXIT_IDENTITY_SQL}
      AND tasks.payload @> '{"work_kind":"coding_mutation","orchestrator":"codex-bridge"}'
      AND NOT (tasks.payload ?| ARRAY['headed_takeover','common_runner','commander_protocol','invocation'])
      AND tasks.payload->>'branch' ~ '^cp-[a-zA-Z0-9._-]+$' AND btrim(r.run_id)<>''
      AND tasks.payload->'current_run_id'=to_jsonb(r.run_id) AND launch->'run_id'=to_jsonb(r.run_id)
      AND (NOT (tasks.payload ? 'run_id') OR tasks.payload->'run_id'=to_jsonb(r.run_id))
      AND receipt->'claimed_by'=to_jsonb(tasks.claimed_by)
      AND tasks.result#>'{coding_pathway_selection,actor}'=to_jsonb(tasks.claimed_by)
      AND candidate @> jsonb_build_object('schema_version',1,'stage','candidate','task_id',tasks.id,
        'current_run_id',r.run_id,'actor',tasks.claimed_by,'repo',launch->>'repo','pr_state','OPEN','merged',false)
      AND (NOT (candidate ? 'run_id') OR candidate->'run_id'=to_jsonb(r.run_id))
      AND (NOT (candidate ? 'base_sha') OR candidate->'base_sha'=tasks.payload->'base_sha')
      AND (NOT (candidate ? 'branch') OR candidate->'branch'=launch->'branch')
      AND candidate->>'repo' ~ '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$'
      AND jsonb_typeof(tasks.payload->'repo')='string'
      AND tasks.payload->>'repo' IN (candidate->>'repo',split_part(candidate->>'repo','/',2))
      AND jsonb_typeof(candidate->'pr_number')='number' AND candidate->>'pr_number' ~ '^[1-9][0-9]*$'
      AND candidate->>'pr_url'='https://github.com/' || (candidate->>'repo') || '/pull/' || (candidate->>'pr_number')
      AND jsonb_typeof(candidate->'head_sha')='string' AND jsonb_typeof(tasks.payload->'base_sha')='string'
      AND candidate->>'head_sha' ~ '^[a-f0-9]{40}$' AND tasks.payload->>'base_sha' ~ '^[a-f0-9]{40}$'
      AND candidate->>'head_sha'<>tasks.payload->>'base_sha'
      AND NOT EXISTS (SELECT FROM task_runs other WHERE other.task_id=tasks.id AND other.id<>r.id
        AND (other.ended_at <= r.started_at AND other.status IN ('success','failed','timeout','cancelled')) IS NOT TRUE)
      AND NOT EXISTS (SELECT FROM callback_queue WHERE (task_id=tasks.id OR run_id=r.run_id) AND processed_at IS NULL)
      AND NOT EXISTS (SELECT FROM task_leases WHERE task_id=tasks.id AND released_at IS NULL)
      AND NOT EXISTS (SELECT FROM capacity_reservations WHERE task_id=tasks.id AND status IS DISTINCT FROM 'released')
      AND NOT EXISTS (SELECT FROM kernel_controller_sessions WHERE task_id=tasks.id AND status='active')
      AND NOT EXISTS (SELECT FROM headed_task_takeovers WHERE task_id=tasks.id)
      AND NOT EXISTS (SELECT FROM initiative_runs WHERE current_task_id=tasks.id AND (phase IN ('done','failed')) IS NOT TRUE)
      AND NOT EXISTS (SELECT FROM device_locks WHERE locked_by=tasks.id::text)
      AND NOT ${nativeAgentOwnerSql('tasks.id')}
    FOR ${lock ? 'UPDATE' : 'SHARE'} OF tasks,r SKIP LOCKED`, [ids]);
  if (rows.length !== ids.length) return false;
  const after = await runtimeOwners();
  return after.ok && rows.every(row => !before.ids.has(row.id) && !before.runs.has(row.run_id)
    && !after.ids.has(row.id) && !after.runs.has(row.run_id));
}
