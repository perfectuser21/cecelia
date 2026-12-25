import { lockDirectCodingSource } from './direct-coding-source.js';

function reject(reason) {
  const code = 'VERIFIED_MERGE_' + reason;
  throw Object.assign(new Error(code), { code });
}

async function lockIdentity(db, id, epoch, historical, direct) {
  const params = [id];
  let condition;
  if (direct && historical) {
    condition = `claimed_by IS NULL AND claimed_at IS NULL AND status='queued' AND blocked_reason IS NULL
      AND blocked_at IS NULL AND blocked_detail IS NULL AND pr_url IS NULL AND pr_status IS NULL AND pr_merged_at IS NULL`;
  } else {
    params.push(epoch);
    condition = "claimed_at=$2::timestamptz AND claimed_by='interactive-dev-skill'";
    if (historical) {
      condition += ` AND status='blocked' AND blocked_reason='pr_not_merged'
        AND blocked_detail='{"message":"PR_MERGE_UNVERIFIED"}'::jsonb`;
    } else {
      params.push(direct?.authority_branch ?? 'cp-12242045-reconcile-blocked');
      condition += " AND status='in_progress' AND blocked_reason IS NULL AND payload->>'repo'='cecelia' AND payload->>'branch'=$3";
    }
  }
  const { rows } = await db.query(`
    SELECT * FROM tasks
    WHERE id=$1 AND ${condition}
      AND task_type='dev' AND executor_kind='headed-session' AND completed_at IS NULL
      AND reviewed_by IS NULL AND review_status='pending' AND blocked_until IS NULL
      AND payload->>'headed_manual'='true' AND payload->>'work_kind'='coding_mutation'
      AND NOT (payload ?| ARRAY['current_run_id','headed_takeover','commander_protocol','parallel_worker',
        'audio_source_plan','owner_decision','stop_requested','cancel_requested','owner_hold'])
    FOR UPDATE`, params);
  if (rows.length !== 1) reject(historical ? 'SNAPSHOT_CHANGED' : 'AUTHORITY_INVALID');
  return rows[0];
}

async function checkLease(db, id, epoch, expectedOwner, historical, direct) {
  const leaseState = !historical
    ? 'lease_until>clock_timestamp() AND released_at IS NULL AND release_reason IS NULL'
    : direct
      ? `lease_until<=released_at AND released_at<=clock_timestamp() AND release_reason='expired_requeued'
        AND on_expire='requeue' AND requeue_count=1`
      : "lease_until<=clock_timestamp() AND released_at<=clock_timestamp() AND release_reason='task_terminal'";
  const lease = await db.query(`
    SELECT task_id FROM task_leases
    WHERE task_id=$1 AND claimed_at=$2::timestamptz AND claimer='interactive-dev-skill'
      AND source='claim' AND ${leaseState}
    FOR UPDATE`, [id, epoch]);
  if (lease.rowCount !== 1) reject('LEASE_INVALID');
  const { rows } = await db.query(`
    SELECT payload->>'owner_sha256' AS digest FROM task_events
    WHERE task_id=$1 AND event_type='pstack_supervisor_bound'
      AND payload->>'epoch'=extract(epoch FROM $2::timestamptz)::text
    FOR UPDATE`, [id, epoch]);
  if (rows.length !== 1 || !/^[a-f0-9]{64}$/.test(rows[0].digest)
    || rows[0].digest !== expectedOwner) reject('SUPERVISOR_INVALID');
}

const releasedClaims = new WeakMap();

export function releasedClaimEpoch(task, taskId) {
  const proof = releasedClaims.get(task);
  if (!proof || proof.id !== taskId) reject('AUTHORITY_INVALID');
  releasedClaims.delete(task);
  return proof.epoch;
}

export async function lockBlockedMerge(db, grant) {
  const { id, epoch, authority_id: authorityId, authority_epoch: authorityEpoch } = grant;
  for (const key of [authorityId, id]) {
    const gate = await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired", [key]);
    if (!gate.rows[0].acquired) reject('ACTIVE_EXECUTION');
  }
  const authority = await lockIdentity(db, authorityId, authorityEpoch, false, grant.direct);
  const task = await lockIdentity(db, id, epoch, true, grant.direct);
  await checkLease(db, id, epoch, grant.owner_sha256, true, grant.direct);
  await checkLease(db, authorityId, authorityEpoch, grant.authority_owner_sha256, false);
  if (grant.direct) await lockDirectCodingSource(db, grant, task, authority);
  const { rows: [holds] } = await db.query(`
    SELECT
      EXISTS(SELECT 1 FROM task_runs WHERE task_id=ANY($1::uuid[])
        AND (ended_at IS NULL OR status NOT IN ('success','failed','timeout','cancelled')))
      OR EXISTS(SELECT 1 FROM initiative_runs WHERE current_task_id=ANY($1::uuid[]))
      OR EXISTS(SELECT 1 FROM headed_task_takeovers WHERE task_id=ANY($1::uuid[]))
      OR EXISTS(SELECT 1 FROM kernel_controller_sessions WHERE task_id=ANY($1::uuid[]) AND status='active')
      OR EXISTS(SELECT 1 FROM capacity_reservations WHERE task_id=ANY($1::uuid[]) AND status<>'released')
      OR EXISTS(SELECT 1 FROM device_locks WHERE locked_by=ANY($2::text[]))
      OR EXISTS(SELECT 1 FROM callback_queue WHERE task_id=ANY($1::uuid[]) AND processed_at IS NULL) AS active,
      EXISTS(SELECT 1 FROM task_dependencies WHERE from_task_id=ANY($1::uuid[]) AND status='pending')
      OR EXISTS(SELECT 1 FROM harness_gaps WHERE source_task_id=ANY($1::uuid[]) AND status<>'resolved')
      OR EXISTS(SELECT 1 FROM harness_gap_dependencies WHERE source_task_id=ANY($1::uuid[]) AND status='pending') AS dependency,
      EXISTS(SELECT 1 FROM pending_actions WHERE status IS DISTINCT FROM 'approved'
        AND (params->>'task_id'=ANY($2::text[]) OR context->>'task_id'=ANY($2::text[])
          OR signature=ANY($3::text[]))) AS approval,
      EXISTS(SELECT 1 FROM projection_commands WHERE entity_id=ANY($1::uuid[])
        AND entity_type='tasks' AND command_type='cancel_requested')
      OR EXISTS(SELECT 1 FROM task_events WHERE task_id=ANY($1::uuid[])
        AND event_type IN ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped')) AS stopped`,
  [[id, authorityId], [id, authorityId], [id, authorityId].map(key => 'owner-decision:' + key)]);
  if (holds.stopped) reject('STOP_REQUESTED');
  if (holds.active) reject('ACTIVE_EXECUTION');
  if (holds.dependency) reject('DEPENDENCY_PENDING');
  if (holds.approval) reject('APPROVAL_REQUIRED');
  if (grant.direct) releasedClaims.set(task, { id, epoch });
  return task;
}
