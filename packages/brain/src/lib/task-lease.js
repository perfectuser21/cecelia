import { createHash } from 'node:crypto';
import { assertAudioPlanCaller, audioPlanFailure, hasAudioPlanMarker, isAudioPlanOwner } from './audio-source-plan-authority.js';
/**
 * task-lease.js — 统一领单租约（派发总闸 G，任务 c5f6e683；迁移 553 task_leases）。
 *
 * 所有外部执行者（factory-dispatcher / coding-workflow-runner / us-price-keyword 领单器 …）走同一个
 * POST /api/brain/tasks/:id/claim，带 lease_seconds 即落租约；执行期间 POST /tasks/:id/heartbeat 续约。
 * Brain 自派的 openclaw-agent（秋米 / workflow_dispatch / 手机队列）在 ssh 起跑后落 Brain 租约
 * （claimer 为空，长度 = 执行超时 + 15 分钟），不靠心跳。
 *
 * task-lease-reaper（scheduler，60s）收过期租约：
 *   - 任务已终态 / 认领已换人 → 只关租约，不动任务
 *   - 领单租约 → 按任务类型现有语义：执行者合同 onStale 为 requeue / release-claim-and-alert → 回队（清认领，
 *     task_leases.requeue_count+1，满 3 次判 failed）；其余（openclaw-agent / script / coding-workflow-runner …外部执行体）
 *     → 判 lost（failed，error_message=lease_expired:…）。领单方可在 claim 时用 on_lease_expire 显式指定。
 *   - Brain 租约 → 先探活（远端 .exit/.pid）：alive 续 15 分钟；dead 且过期不足 10 分钟留给专属收割；
 *     dead 超宽限或 unknown → 判 lost。这把 openclaw-agent「生死未知不处置」接上了收口。
 *   - 回队 / 判 lost 都释放该任务持有的设备锁（锁跟租约走）。
 * 心跳与落租约时同步把任务持有的设备锁 expires_at 拉到 lease_until。
 */
import { assertCanvasClaim } from './canvas-batch-source.js';
import { EXECUTOR_CONTRACTS, resolveLivenessKind } from '../executor-contracts.js';
import { releaseDeviceLocksHeldBy, unresolvedNativeAgentSql } from '../device-lock-helpers.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { recordTaskEventSafe } from './task-event-log.js';
import { TASK_TYPE_REGISTRY, isExternalWorkerTask, isRetiredDevelopmentTask } from './task-type-registry.js';
import { validClaimEpoch } from './task-lease-finish.js';
import { transaction } from '../execution-directory/store.js';
const externalWorkerTypes = Object.keys(TASK_TYPE_REGISTRY).filter(task_type => isExternalWorkerTask({ task_type }));

export const LEASE_MIN_SECONDS = 30;
export const LEASE_MAX_SECONDS = 4 * 3600;
export const BRAIN_LEASE_MARGIN_SECONDS = 900;
export const BRAIN_LEASE_EXTEND_SECONDS = 900;
export const BRAIN_LEASE_MAX_EXTENDS = 8;
export const DEAD_GRACE_SECONDS = 600;
const ON_EXPIRE = new Set(['auto', 'requeue', 'fail']);
const REQUEUE_ON_STALE = new Set(['requeue', 'release-claim-and-alert']);
export const LEASE_MAX_REQUEUES = 3;
const REAP_BATCH = 50;
const PROBE_BUDGET = 10;
const ACTIVE = ['queued', 'in_progress'];

/** 越界夹紧；非数字返回 null（= 不落租约）。 */
export function clampLeaseSeconds(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return null;
  return Math.min(LEASE_MAX_SECONDS, Math.max(LEASE_MIN_SECONDS, n));
}

/** 过期处置：'requeue' | 'fail'。显式 on_expire 优先，否则按执行者合同 onStale。 */
export function resolveExpiryAction(task, lease) {
  if (lease?.on_expire === 'requeue' || lease?.on_expire === 'fail') return lease.on_expire;
  const kind = resolveLivenessKind(task) || 'headed-session';
  const onStale = EXECUTOR_CONTRACTS[kind]?.onStale;
  return REQUEUE_ON_STALE.has(onStale) ? 'requeue' : 'fail';
}

async function syncDeviceLocks(pool, taskId, leaseUntil) {
  await pool.query('UPDATE device_locks SET expires_at = $2::timestamptz WHERE locked_by = $1', [String(taskId), leaseUntil]);
}

async function upsertLease(pool, { taskId, claimer, source, onExpire, seconds }) {
  const { rows } = await pool.query(
    `INSERT INTO task_leases (task_id, claimer, source, on_expire, lease_seconds, lease_until, claimed_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + ($5::int * INTERVAL '1 second'), NOW())
     ON CONFLICT (task_id) DO UPDATE SET
       claimer = EXCLUDED.claimer, source = EXCLUDED.source, on_expire = EXCLUDED.on_expire,
       lease_seconds = EXCLUDED.lease_seconds, lease_until = EXCLUDED.lease_until, claimed_at = NOW(),
       heartbeat_at = NULL, heartbeat_count = 0, extend_count = 0, released_at = NULL, release_reason = NULL
     RETURNING lease_until, lease_seconds, on_expire`,
    [taskId, claimer, source, onExpire, seconds],
  );
  const lease = rows?.[0] ?? null;
  if (lease?.lease_until) await syncDeviceLocks(pool, taskId, lease.lease_until);
  return lease;
}

/** 显式领取并启动：状态与租约必须同事务提交，旧 claim 不受影响。 */
async function claimAndStart(pool, { taskId, claimer, kind, forceKind, seconds, expire, audioPlanCaller }) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const current = await db.query('SELECT id, task_type, payload FROM tasks WHERE id=$1 FOR UPDATE', [taskId]);
    if (isRetiredDevelopmentTask(current.rows?.[0])) {
      await db.query('ROLLBACK');
      return { status: 410, body: { error: 'task_type_retired' } };
    }
    await assertCanvasClaim(db, current.rows[0], kind, {
      lock: true, audioClaim: { caller: audioPlanCaller, claimer, start: true },
    });
    const plannedAudio = hasAudioPlanMarker(current.rows[0]?.payload);
    if (plannedAudio && expire === 'fail') throw audioPlanFailure('audio_source_plan_expiry_invalid');
    const { rows } = await db.query(
      `UPDATE tasks SET claimed_by = $1, claimed_at = NOW(),
              executor_kind = CASE WHEN $4 THEN $3 ELSE COALESCE(executor_kind, $3) END,
              status = 'in_progress', started_at = COALESCE(started_at, NOW()), updated_at = NOW(),
              status_history = CASE WHEN status = 'queued' THEN COALESCE(status_history, '[]'::jsonb) ||
                jsonb_build_array(jsonb_build_object('from', status, 'to', 'in_progress', 'source', 'claim', 'changed_at', NOW()))
                ELSE status_history END
        WHERE id = $2 AND claimed_by IS NULL AND status IN ('queued', 'in_progress')
          AND NOT ${unresolvedNativeAgentSql('tasks.id::text')}
          AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
        RETURNING id, claimed_by, claimed_at, claimed_at::text AS claim_epoch, executor_kind, status, started_at`,
      [claimer, taskId, kind, forceKind],
    );
    if (!rows.length) {
      const existing = await db.query('SELECT status, claimed_by, claimed_at FROM tasks WHERE id = $1', [taskId]);
      await db.query('ROLLBACK');
      return existing.rows.length
        ? { status: 409, body: { error: 'Task cannot be claimed and started', ...existing.rows[0] } }
        : { status: 404, body: { error: 'Task not found', id: taskId } };
    }
    const lease = await upsertLease(db, { taskId, claimer, source: 'claim', onExpire: plannedAudio ? 'requeue' : expire, seconds });
    if (!lease?.lease_until) throw Error('Task start lease receipt missing');
    await db.query('COMMIT');
    return { status: 200, body: { ...rows[0], lease_until: lease.lease_until, lease_seconds: lease.lease_seconds, on_lease_expire: lease.on_expire } };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

/**
 * 统一 claim：原子认领（claimed_by IS NULL 才成功），带 leaseSeconds 时落租约。
 * @returns {{status:number, body:object}}
 */
export async function claimTaskWithLease(pool, { taskId, claimer, executorKind, leaseSeconds, onExpire, start, audioPlanCaller } = {}) {
  if (!claimer) return { status: 400, body: { error: 'claimer is required' } };
  const expire = onExpire ?? 'auto';
  if (!ON_EXPIRE.has(expire)) return { status: 400, body: { error: 'on_lease_expire must be auto|requeue|fail' } };
  const seconds = clampLeaseSeconds(leaseSeconds);
  if (start !== undefined && typeof start !== 'boolean') return { status: 400, body: { error: 'start must be boolean' } };
  if (start === true && seconds === null) return { status: 400, body: { error: 'start requires valid lease_seconds' } };
  if (executorKind === 'coding-workflow-runner') return { status: 410, body: { error: 'executor_kind_retired' } };
  const kind = executorKind || 'headed-session';
  const forceKind = kind === 'external-worker';
  if (start === true) return claimAndStart(pool, { taskId, claimer, kind, forceKind, seconds, expire, audioPlanCaller });
  return transaction(pool, async db => {
  const current = await db.query('SELECT id, task_type, payload FROM tasks WHERE id=$1 FOR UPDATE', [taskId]);
  if (isRetiredDevelopmentTask(current.rows?.[0])) return { status: 410, body: { error: 'task_type_retired' } };
  await assertCanvasClaim(db, current.rows?.[0], kind, { lock: true });
  const result = await db.query(
    `UPDATE tasks SET claimed_by = $1, claimed_at = NOW(),
            executor_kind = CASE WHEN $4 THEN $3 ELSE COALESCE(executor_kind, $3) END
      WHERE id = $2 AND claimed_by IS NULL AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
        AND NOT ${unresolvedNativeAgentSql('tasks.id::text')}
      RETURNING id, claimed_by, claimed_at, claimed_at::text AS claim_epoch, executor_kind`,
    [claimer, taskId, kind, forceKind],
  );
  if (!result.rows?.length) {
    const existing = await db.query('SELECT claimed_by, claimed_at FROM tasks WHERE id = $1', [taskId]);
    if (!existing.rows?.length) return { status: 404, body: { error: 'Task not found', id: taskId } };
    return { status: 409, body: { error: 'Task already claimed', claimed_by: existing.rows[0].claimed_by, claimed_at: existing.rows[0].claimed_at } };
  }
  const body = { ...result.rows[0] };
  if (seconds !== null) {
    const lease = await upsertLease(db, { taskId, claimer, source: 'claim', onExpire: expire, seconds });
    body.lease_until = lease?.lease_until ?? null;
    body.lease_seconds = lease?.lease_seconds ?? seconds;
    body.on_lease_expire = lease?.on_expire ?? expire;
  }
  return { status: 200, body };
  });
}

/** 仅供服务端授权事务衔接既有真实claim；不重新认领，不复活任何旧租约。 */
export async function ensureClaimedTaskLease({ taskId, claimer, claimedAt, leaseSeconds = 3600 } = {}, { transactionClient: db } = {}) {
  const seconds = clampLeaseSeconds(leaseSeconds);
  if (!db?.query || !taskId || typeof claimer !== 'string' || !claimer.trim()
    || typeof claimedAt !== 'string' || !Number.isFinite(Date.parse(claimedAt)) || seconds === null) throw Error('task_claim_lease_identity_conflict');
  const task = (await db.query(`SELECT id,claimed_by,claimed_at FROM tasks
    WHERE id=$1 AND claimed_by=$2 AND claimed_at = $3::timestamptz AND status='in_progress'
      AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1' FOR UPDATE`, [taskId, claimer, claimedAt])).rows[0];
  if (!task) throw Error('task_claim_lease_identity_conflict');
  const locked = (await db.query('SELECT * FROM task_leases WHERE task_id=$1 FOR UPDATE', [taskId])).rows[0];
  if (locked) {
    // LockRows可能在取时投影之后等待；拿到锁后独立取时，拒绝等待期间已经到期的租约。
    const existing = (await db.query(`SELECT *, claimed_at >= $2::timestamptz AND claimed_at <= clock_timestamp() AS claim_matches,
      lease_until > clock_timestamp() AS active FROM task_leases WHERE task_id=$1`, [taskId, claimedAt])).rows[0];
    if (!existing || existing.claimer !== claimer || existing.source !== 'claim' || existing.released_at
      || existing.claim_matches !== true || existing.active !== true) throw Error('task_claim_lease_conflict');
    return existing;
  }
  const lease = (await db.query(`INSERT INTO task_leases (task_id,claimer,source,on_expire,claimed_at,lease_seconds,lease_until)
    VALUES ($1,$2,'claim','auto',$3::timestamptz,$4,clock_timestamp()+($4::int * INTERVAL '1 second'))
    ON CONFLICT (task_id) DO NOTHING RETURNING *`, [taskId, claimer, claimedAt, seconds])).rows[0];
  if (!lease) throw Error('task_claim_lease_conflict');
  await syncDeviceLocks(db, taskId, lease.lease_until);
  return lease;
}

async function renewSupervisor(pool, {taskId, claimer, claimEpoch, pstackOwner, leaseSeconds}) {
  const denied = {ok:false, reason:'lease_lost'};
  if (typeof pstackOwner !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pstackOwner)
    || typeof claimer !== 'string' || !claimer.trim() || !validClaimEpoch(claimEpoch)
    || (leaseSeconds !== undefined && (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < LEASE_MIN_SECONDS || leaseSeconds > LEASE_MAX_SECONDS))) return denied;
  const digest = createHash('sha256').update(pstackOwner).digest('hex');
  return transaction(pool, async db => {
    // 先锁任务，再用新语句的快照读取同一代次绑定，避免并发首跳各自拿到执行权。
    const task = (await db.query(
      `SELECT extract(epoch FROM claimed_at)::text AS epoch FROM tasks
       WHERE id=$1 AND claimed_by=$2 AND claimed_at=$3::timestamptz
         AND status='in_progress' AND task_type='dev' AND executor_kind='headed-session'
         AND payload->>'work_kind'='coding_mutation' AND payload->>'headed_manual'='true'
         AND NOT (payload ?| ARRAY['current_run_id','headed_takeover','commander_protocol','parallel_worker','audio_source_plan'])
       FOR UPDATE`, [taskId, claimer, claimEpoch])).rows[0];
    if (!task) return denied;
    const prior = await db.query(
      `SELECT payload->>'owner_sha256' AS digest FROM task_events
       WHERE task_id=$1 AND event_type='pstack_supervisor_bound' AND payload->>'epoch'=$2 LIMIT 2`,
      [taskId, task.epoch]);
    if (prior.rowCount > 1 || (prior.rowCount && prior.rows[0].digest !== digest)) return denied;
    const lease = (await db.query(
      `UPDATE task_leases SET lease_until=clock_timestamp()+lease_seconds*interval '1 second',
        heartbeat_at=clock_timestamp(), heartbeat_count=heartbeat_count+1
       WHERE task_id=$1 AND claimer=$2 AND claimed_at=$3::timestamptz AND source='claim'
         AND released_at IS NULL AND lease_until>clock_timestamp() AND ($4::int IS NULL OR lease_seconds=$4)
       RETURNING task_id, lease_until, heartbeat_count, lease_seconds`,
      [taskId, claimer, claimEpoch, leaseSeconds ?? null])).rows[0];
    if (!lease) return denied;
    if (!prior.rowCount) {
      const bound = await db.query(
        `INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'pstack_supervisor_bound',$2::jsonb)`,
        [taskId, JSON.stringify({epoch:task.epoch, owner_sha256:digest})]);
      if (bound.rowCount !== 1) throw Error('pstack_supervisor_binding_failed');
    }
    await syncDeviceLocks(db, taskId, lease.lease_until);
    return {ok:true, lease, pstackOwner};
  });
}

/** 心跳续约：先锁同owner活跃任务再更新lease，和清理器同序；不改变认领时间。 */
export async function heartbeatTaskLease(pool, options = {}) {
  if (options.pstackOwner !== undefined) return renewSupervisor(pool, options);
  const { taskId, claimer, leaseSeconds, claimEpoch, audioPlanCaller } = options;
  if (claimEpoch !== undefined && !validClaimEpoch(claimEpoch)) return { ok: false, reason: 'lease_lost' };
  const seconds = clampLeaseSeconds(leaseSeconds);
  const { rows } = await pool.query(
    `WITH owned_task AS MATERIALIZED (
       SELECT id, task_type, claimed_at, COALESCE(payload ? 'audio_source_plan', false) AS planned_audio
       FROM tasks WHERE id = $1 AND claimed_by = $2 AND status IN ('queued', 'in_progress')
          AND (NOT COALESCE(payload ? 'audio_source_plan', false)
            OR ($6::boolean AND $4::timestamptz IS NOT NULL AND status='in_progress'))
          AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2' AND payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
          AND ($4::timestamptz IS NULL OR claimed_at=$4::timestamptz)
          AND (NOT(task_type=ANY($5::text[])) OR $4::timestamptz IS NOT NULL)
        FOR UPDATE
     )
     UPDATE task_leases l
        SET lease_seconds = COALESCE($3::int, l.lease_seconds),
            lease_until = NOW() + (COALESCE($3::int, l.lease_seconds) * INTERVAL '1 second'),
            heartbeat_at = NOW(), heartbeat_count = l.heartbeat_count + 1
       FROM owned_task t
      WHERE l.task_id = $1 AND t.id = l.task_id AND l.claimer = $2 AND l.released_at IS NULL
        AND ($4::timestamptz IS NULL OR l.claimed_at=$4::timestamptz)
        AND (NOT(t.task_type=ANY($5::text[]) OR t.planned_audio)
          OR (l.claimed_at=t.claimed_at AND l.source='claim' AND l.lease_until>clock_timestamp()))
      RETURNING l.task_id, l.lease_until, l.heartbeat_count, l.lease_seconds`,
    [taskId, claimer, seconds, claimEpoch ?? null, externalWorkerTypes, isAudioPlanOwner(audioPlanCaller, claimer)],
  );
  if (rows?.length) {
    await syncDeviceLocks(pool, taskId, rows[0].lease_until);
    return { ok: true, lease: rows[0] };
  }
  const cur = await pool.query("SELECT status, claimed_by, payload ? 'audio_source_plan' AS planned_audio FROM tasks WHERE id = $1", [taskId]);
  const { planned_audio: plannedAudio, ...task } = cur.rows?.[0] ?? {};
  if (plannedAudio) assertAudioPlanLeaseOwner(audioPlanCaller, claimer);
  return { ok: false, reason: 'lease_lost', task: cur.rows?.length ? task : null };
}

function assertAudioPlanLeaseOwner(caller, claimer) {
  assertAudioPlanCaller(caller);
  if (!isAudioPlanOwner(caller, claimer)) throw audioPlanFailure('audio_source_actor_mismatch', 403);
}

/** 关闭领单租约。计划任务同时交还原单，以便同一 owner 获得新的认领世代。 */
export async function releaseTaskLease(pool, { taskId, claimer, reason, claimEpoch, audioPlanCaller } = {}) {
  if (claimEpoch !== undefined && !validClaimEpoch(claimEpoch)) return { released: false };
  return transaction(pool, async db => {
  const locked = await db.query("SELECT id, payload ? 'audio_source_plan' AS planned_audio FROM tasks WHERE id=$1 FOR UPDATE", [taskId]);
  const plannedAudio = locked.rows?.[0]?.planned_audio === true;
  if (plannedAudio) {
    assertAudioPlanLeaseOwner(audioPlanCaller, claimer);
    if (!claimEpoch) throw audioPlanFailure('audio_source_plan_claim_mismatch');
  }
  const { rows } = await db.query(
    `WITH owned_task AS MATERIALIZED (
       SELECT id,task_type,claimed_at FROM tasks WHERE id=$1
         AND (NOT $6::boolean OR (claimed_by=$2 AND claimed_at=$4::timestamptz AND status='in_progress'))
         AND NOT ${unresolvedNativeAgentSql('tasks.id::text')}
         AND (NOT(task_type=ANY($5::text[])) OR
           (claimed_by=$2 AND claimed_at=$4::timestamptz AND status='in_progress')) FOR UPDATE
     )
     UPDATE task_leases l SET released_at=clock_timestamp(), release_reason=$3 FROM owned_task t
      WHERE l.task_id=$1 AND t.id=l.task_id AND l.claimer IS NOT DISTINCT FROM $2 AND l.released_at IS NULL
        AND ($4::timestamptz IS NULL OR l.claimed_at=$4::timestamptz)
        AND (NOT(t.task_type=ANY($5::text[])) OR l.claimed_at=t.claimed_at)
        AND (NOT $6::boolean OR (l.claimed_at=t.claimed_at AND l.source='claim' AND l.lease_until>clock_timestamp()))
      RETURNING l.task_id`,
    [taskId, claimer ?? null, String(reason || 'released_by_claimer').slice(0, 200), claimEpoch ?? null, externalWorkerTypes, plannedAudio],
  );
  if (plannedAudio && rows?.length) {
    const requeued = await db.query(
      `UPDATE tasks SET status='queued', claimed_by=NULL, claimed_at=NULL, updated_at=NOW(),
         status_history=COALESCE(status_history, '[]'::jsonb) || jsonb_build_array(
           jsonb_build_object('from', 'in_progress', 'to', 'queued', 'source', 'lease_release', 'changed_at', NOW()))
        WHERE id=$1 AND status='in_progress' AND claimed_by=$2 AND claimed_at=$3::timestamptz
        RETURNING id`,
      [taskId, claimer, claimEpoch],
    );
    if (!requeued.rowCount) throw audioPlanFailure('audio_source_plan_claim_mismatch');
  }
  return { released: Boolean(rows?.length) };
  });
}

/** Brain 自派执行（openclaw-agent）落租约：claimer 为空，过期先探活。 */
export async function setBrainLease(pool, taskId, seconds) {
  const s = clampLeaseSeconds(seconds) ?? LEASE_MAX_SECONDS;
  return upsertLease(pool, { taskId, claimer: null, source: 'brain', onExpire: 'auto', seconds: s });
}

async function markReleased(pool, taskId, reason) {
  await pool.query(
    'UPDATE task_leases SET released_at = NOW(), release_reason = $2 WHERE task_id = $1 AND released_at IS NULL',
    [taskId, reason],
  );
}

async function defaultProbe(task) {
  const kind = resolveLivenessKind(task);
  const probe = EXECUTOR_CONTRACTS[kind]?.probe;
  if (!probe) return 'unknown';
  try { return await probe(task, { allowDefaultPool: false }); } catch { return 'unknown'; }
}

async function requeue(pool, row, why) {
  const { rows } = await pool.query(
    `UPDATE tasks SET status = 'queued', claimed_by = NULL, claimed_at = NULL,
            error_message = $2, updated_at = NOW()
      WHERE id = $1 AND status IN ('queued', 'in_progress') AND claimed_by IS NOT DISTINCT FROM $3
      RETURNING id`,
    [row.task_id, why, row.task_claimed_by],
  );
  if (!rows?.length) return false;
  await pool.query('UPDATE task_leases SET requeue_count = requeue_count + 1 WHERE task_id = $1', [row.task_id]);
  return true;
}

async function failLost(pool, row, why, detail) {
  const where = row.source === 'claim' ? { sql: 'claimed_by IS NOT DISTINCT FROM $1', params: [row.task_claimed_by] } : undefined;
  const r = await finalizeTask(pool, row.task_id, 'failed', {
    set: { error_message: why, completed_at: 'now' },
    mergeResult: { lease_expired: { ...detail, at: new Date().toISOString() } },
    onlyIfStatus: ACTIVE, relay: false,
    ...(where ? { where } : {}),
  });
  return (r?.rowCount ?? 0) > 0;
}

/** 一轮：返回 { requeued, failed, extended, released, skipped }。 */
export async function reapExpiredLeases(pool, deps = {}) {
  const probe = deps.probe ?? defaultProbe;
  const out = { requeued: 0, failed: 0, extended: 0, released: 0, skipped: 0 };
  const { rows } = await pool.query(
    `SELECT l.task_id, l.claimer, l.source, l.on_expire, l.lease_until, l.extend_count, l.heartbeat_count, l.requeue_count,
            l.claimed_at::text AS lease_epoch,
            EXTRACT(EPOCH FROM (NOW() - l.lease_until))::int AS expired_sec,
            t.id, t.status, t.task_type, t.executor_kind, t.claimed_by AS task_claimed_by,
            t.payload
       FROM task_leases l LEFT JOIN tasks t ON t.id = l.task_id
      WHERE l.released_at IS NULL AND l.lease_until < NOW()
      ORDER BY l.lease_until ASC
      LIMIT ${REAP_BATCH}`,
  );
  let probes = 0;
  let events = [];
  const processRow = async (pool, row) => {
    if (['commander-v2','commander-foundation-v1'].includes(row.payload?.commander_protocol)) { out.skipped++; return; }
    const native = await pool.query(`SELECT 1 FROM tasks WHERE id=$1 AND ${unresolvedNativeAgentSql('tasks.id::text')}`, [row.task_id]);
    if (native.rows.length) {
      const renewed = await pool.query(`UPDATE task_leases SET lease_until=NOW()+($2::int * INTERVAL '1 second'),
        extend_count=extend_count+1 WHERE task_id=$1 AND released_at IS NULL RETURNING lease_until`, [row.task_id, BRAIN_LEASE_EXTEND_SECONDS]);
      if (renewed.rows[0]?.lease_until) await syncDeviceLocks(pool, row.task_id, renewed.rows[0].lease_until);
      events.push(['native_agent_lease_retained_unsettled', { source: row.source }]); out.extended++; return;
    }
    if (!row.id || !ACTIVE.includes(row.status)) {
      await markReleased(pool, row.task_id, 'task_terminal');
      out.released++;
      return;
    }
    if (row.source === 'claim' && row.task_claimed_by !== row.claimer) {
      await markReleased(pool, row.task_id, 'claim_changed');
      out.released++;
      return;
    }
    const detail = {
      claimer: row.claimer, source: row.source, lease_until: row.lease_until,
      heartbeat_count: row.heartbeat_count, expired_sec: row.expired_sec,
    };
    let reason = `lease_expired: ${row.source === 'brain' ? 'brain lease' : `claimer=${row.claimer}`} 过期 ${row.expired_sec}s 无心跳`;
    let action;
    if (row.source === 'brain') {
      if (probes >= PROBE_BUDGET) { out.skipped++; return; }
      probes++;
      const verdict = await probe(row);
      detail.probe = verdict;
      // 获客跨机控制器断网不能证明远端手机已停；未知只续租保锁，专属收割/人工只读恢复，禁止重发。
      if (row.payload?.leadgen_run) {
        const renewed=await pool.query("UPDATE task_leases SET lease_until=NOW()+($2::int * INTERVAL '1 second'),extend_count=extend_count+1 WHERE task_id=$1 AND released_at IS NULL RETURNING lease_until",[row.task_id,BRAIN_LEASE_EXTEND_SECONDS]);
        if(renewed.rows?.[0]?.lease_until)await syncDeviceLocks(pool,row.task_id,renewed.rows[0].lease_until);
        events.push(['leadgen_lease_retained_unknown_or_alive', detail]);out.extended++;return;
      }
      if (verdict === 'alive' && row.extend_count < BRAIN_LEASE_MAX_EXTENDS) {
        await pool.query(
          `UPDATE task_leases SET lease_until = NOW() + ($2::int * INTERVAL '1 second'), extend_count = extend_count + 1
            WHERE task_id = $1 AND released_at IS NULL`,
          [row.task_id, BRAIN_LEASE_EXTEND_SECONDS],
        );
        events.push(['lease_extended_alive', detail]);
        out.extended++;
        return;
      }
      if (verdict === 'dead' && row.expired_sec < DEAD_GRACE_SECONDS) { out.skipped++; return; }
      reason = `lease_expired: brain lease 过期 ${row.expired_sec}s，probe=${verdict}`;
      action = 'fail';
    } else {
      const plannedAudio = hasAudioPlanMarker(row.payload);
      action = plannedAudio ? 'requeue' : resolveExpiryAction(row, row);
      const requeues = Number(row.requeue_count ?? 0) + 1;
      if (!plannedAudio && action === 'requeue' && requeues >= LEASE_MAX_REQUEUES) {
        action = 'fail';
        reason = `${reason}；retries_exhausted ${requeues}/${LEASE_MAX_REQUEUES}`;
      }
    }
    const done = action === 'requeue' ? await requeue(pool, row, reason) : await failLost(pool, row, reason, detail);
    if (!done) {
      await markReleased(pool, row.task_id, 'task_changed');
      out.released++;
      return;
    }
    await releaseDeviceLocksHeldBy(row.task_id, pool);
    await markReleased(pool, row.task_id, action === 'requeue' ? 'expired_requeued' : 'expired_lost');
    events.push(['lease_expired', { ...detail, action, reason }]);
    if (action === 'requeue') out.requeued++;
    else { out.failed++; return { terminal: 'failed' }; }
    };
  for (const snapshot of rows ?? []) {
    const db = await pool.connect();
    let action;
    events = [];
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [snapshot.task_id]);
      await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [snapshot.task_id]);
      // Re-read after both locks: a snapshot may predate heartbeat, replacement claim, or terminal settlement.
      const current = (await db.query(`SELECT l.task_id,l.claimer,l.source,l.on_expire,l.lease_until,
          l.extend_count,l.heartbeat_count,l.requeue_count,l.claimed_at::text AS lease_epoch,
          EXTRACT(EPOCH FROM (clock_timestamp()-l.lease_until))::int AS expired_sec,
          t.id,t.status,t.task_type,t.executor_kind,t.claimed_by AS task_claimed_by,t.payload
        FROM task_leases l LEFT JOIN tasks t ON t.id=l.task_id
        WHERE l.task_id=$1 AND l.released_at IS NULL AND l.lease_until<clock_timestamp()`, [snapshot.task_id])).rows[0];
      if (!current || current.lease_epoch !== snapshot.lease_epoch || current.claimer !== snapshot.claimer
        || current.source !== snapshot.source) out.skipped++;
      else action = await processRow(db, current);
      await db.query('COMMIT');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
    for (const [name, detail] of events) await recordTaskEventSafe(pool, snapshot.task_id, name, detail);
    if (action?.terminal) await (deps.afterTransition ?? afterTerminalTransition)(pool, snapshot.task_id, action.terminal);
  }
  return out;
}
