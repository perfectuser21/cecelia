import { isDeepStrictEqual } from 'node:util';
import { codingHistorySql, noRuntimeWriter, projectExitSql } from './coding-slot-history.js';
import { nativeAgentOwnerSql } from './native-agent-authority.js';

export function projectOccupantSql(alias) {
  return `(${alias}.status = 'in_progress' OR (${alias}.status = 'queued' AND ${alias}.claimed_by IS NOT NULL)
    OR (${alias}.status = 'blocked' AND to_jsonb(${alias})->>'blocked_reason' = 'managed_coding_worker_exited'))`;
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
  if (!await projectWritersIdle(db, ids)) return false;
  const first = await verifyExits(db, ids, lock);
  if (!first) return false;
  if (!lock) {
    if (first.size && !isDeepStrictEqual(first, await verifyExits(db, ids, lock))) return false;
    return projectWritersIdle(db, ids);
  }

  const { rows } = await db.query(`
    SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || id::text, 0)) AS acquired
    FROM unnest($1::uuid[]) AS peers(id)
    WHERE current_setting('transaction_isolation')='read committed'`, [ids]);
  if (rows.length !== ids.length || rows.some(row => row.acquired !== true)) return false;
  return isDeepStrictEqual(first, await verifyExits(db, ids, lock));
}

async function verifyExits(db, ids, lock) {
  const { MANAGED_EXIT_IDENTITY_SQL, runtimeOwners } = await import('./slot-ownership-count.js');
  const before = await runtimeOwners();
  if (!before.ok) return false;
  const { rows } = await db.query(`
    SELECT tasks.id, r.run_id, tasks.xmin::text AS task_version, r.xmin::text AS run_version, history.versions,
      CASE WHEN tasks.status='blocked' THEN candidate END AS blocked_candidate,
      (SELECT e.payload->>'candidate_sha256' FROM task_events e WHERE e.task_id=tasks.id
        AND e.event_type='managed_open_pr_exit_blocked' AND e.payload->>'run_id'=r.run_id LIMIT 1) AS blocked_candidate_sha256
    FROM tasks JOIN task_runs r ON r.task_id=tasks.id AND r.run_id=tasks.payload->>'current_run_id'
    CROSS JOIN LATERAL (SELECT r.context->'coding_launch' AS launch, r.result->'managed_coding_exit' AS receipt,
      tasks.result->'ship_candidate' AS candidate) evidence
    ${codingHistorySql}
    WHERE tasks.id=ANY($1::uuid[]) AND (tasks.status='in_progress' OR
      (tasks.status='blocked' AND to_jsonb(tasks)->>'blocked_reason'='managed_coding_worker_exited')) AND tasks.task_type='codex_dev'
      AND tasks.executor_kind='external-worker' AND btrim(tasks.claimed_by)<>''
      AND ((r.status='running' AND r.ended_at IS NULL) OR
        (r.status='failed' AND r.ended_at IS NOT NULL AND r.error_message='managed_coding_worker_exited'))
      AND ${MANAGED_EXIT_IDENTITY_SQL}
      AND tasks.payload @> '{"work_kind":"coding_mutation","orchestrator":"codex-bridge"}'
      AND NOT (tasks.payload ?| ARRAY['headed_takeover','common_runner','commander_protocol','invocation'])
      AND tasks.payload->>'branch' ~ '^cp-[a-zA-Z0-9._-]+$' AND btrim(r.run_id)<>''
      AND tasks.payload->'current_run_id'=to_jsonb(r.run_id) AND launch->'run_id'=to_jsonb(r.run_id)
      AND (NOT (tasks.payload ? 'run_id') OR tasks.payload->'run_id'=to_jsonb(r.run_id))
      AND receipt->'claimed_by'=to_jsonb(tasks.claimed_by)
      AND ${projectExitSql}
      AND NOT EXISTS (SELECT FROM device_locks WHERE locked_by=tasks.id::text)
      AND NOT ${nativeAgentOwnerSql('tasks.id')}
    FOR ${lock ? 'UPDATE' : 'SHARE'} OF tasks,r SKIP LOCKED`, [ids]);
  if (rows.length !== ids.length) return false;
  const { managedCandidateDigest } = await import('./managed-pr-candidate-write.js');
  if (rows.some(row => row.blocked_candidate && managedCandidateDigest(row.blocked_candidate)!==row.blocked_candidate_sha256)) return false;
  const after = await runtimeOwners();
  if (!after.ok || !rows.every(row => noRuntimeWriter(before, after, row.id, row.run_id, row.versions))) return false;
  return new Map(rows.filter(row => row.versions || row.blocked_candidate).map(row => [row.id, row]));
}
