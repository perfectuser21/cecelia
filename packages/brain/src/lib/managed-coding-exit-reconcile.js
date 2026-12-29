import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields, load } from './managed-coding-exit-identity.js';

export async function reconcileManagedCodingExit({ pool, taskId }, {
  inspect, finishRun, emit, transaction, reconcileMerge, openRecovery,
} = {}) {
  const task = await load(pool, taskId);
  const identity = binding(task, { allowCandidate: true });
  if (!identity) return { status: 'unconfirmed' };
  let receipt;
  try {
    const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
    receipt = await inspectRun({ pool, ...identity });
  } catch { return { status: 'unconfirmed' }; }
  if (receipt?.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !Number.isInteger(receipt.exit_code) || receipt.exit_code === 0
    || !identityFields.every(key => receipt[key] === identity[key])) return { status: 'unconfirmed' };
  const transact = transaction ?? (await import('../execution-directory/store.js')).transaction;
  const finish = finishRun ?? (await import('./task-run.js')).finishRun;
  const emitRunEvent = emit ?? (await import('../event-bus.js')).emit;
  const events = [];
  let freshExit;
  const result = await transact(pool, async db => {
    const gate = await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0)) AS acquired WHERE current_setting('transaction_isolation')='read committed'", [taskId]);
    if (gate.rows[0]?.acquired !== true) return { status: 'conflict' };
    const current = await load(db, taskId, true);
    if (!current || current.project_id !== task.project_id || !isDeepStrictEqual(binding(current, { allowCandidate: true }), identity)
      || current.claimed_by !== task.claimed_by || current.claimed_at !== task.claimed_at
      || !isDeepStrictEqual(current.payload, task.payload)
      || !isDeepStrictEqual(current.result, task.result)) return { status: 'changed' };
    await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE', [taskId]);
    const safe = await db.query(`SELECT 1 FROM tasks t WHERE t.id=$1
      AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
      AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type IN
        ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
      AND NOT EXISTS (SELECT 1 FROM projection_commands c WHERE c.entity_id=t.id
        AND c.entity_type='tasks' AND c.command_type='cancel_requested')
      AND NOT EXISTS (SELECT 1 FROM callback_queue c WHERE c.task_id=t.id AND c.processed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id=t.id AND r.run_id<>$2
        AND (r.ended_at IS NULL OR r.status NOT IN ('success','failed','timeout','cancelled')))
      AND NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=t.id AND l.released_at IS NULL
        AND (l.claimer IS DISTINCT FROM t.claimed_by OR l.claimed_at IS DISTINCT FROM t.claimed_at))`, [taskId, identity.run_id]);
    if (safe.rowCount !== 1) return { status: 'conflict' };
    const record = { ...identity, schema_version: receipt.schema_version, status: receipt.status,
      claimed_by: task.claimed_by, claimed_at: task.claimed_at,
      exit_code: receipt.exit_code, signal: receipt.signal ?? null,
      observed_at: new Date().toISOString(), retry_safe: false };
    const pendingDelivery = Boolean(current.result?.ship_candidate);
    if (pendingDelivery) {
      const { recordPendingCodingExit } = await import('./task-run.js');
      await recordPendingCodingExit(db, record);
      freshExit = { launch: current.coding_launch, receipt: record, candidate: current.result.ship_candidate };
    } else {
      const finished = await finish({ runId: identity.run_id, status: 'failed', exitCode: receipt.exit_code,
        artifacts: current.artifacts, error: 'managed_coding_worker_exited', result: { managed_coding_exit: record } },
      { pool: db, strict: true, emit: async (...args) => { events.push(args); } });
      if (!finished.updated) throw new Error('managed_coding_exit_run_changed');
      await blockExitedManagedCoding(db, current, identity.run_id);
    }
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)", [taskId, record]);
    return { status: pendingDelivery ? 'released' : 'failed' };
  });
  for (const event of events) await emitRunEvent(...event);
  if (result.status === 'released' && task.payload?.director_request === true) {
    const reconcile = reconcileMerge ?? (await import('./verified-merge-reconciliation.js')).reconcileVerifiedMerge;
    try {
      const {initialObservation}=await import('./managed-initial-observation.js');
      if(initialObservation(task)){
        const recover=openRecovery??(await import('./managed-coding-open-pr-recovery.js')).recoverOpenPrCandidateExit;
        return {...result,delivery:await recover({pool,taskId})};
      }
      const delivery = await reconcile({ pool, taskId, managedDelivery: true, freshExit });
      return { ...result, delivery };
    } catch (error) {
      return { ...result, delivery: { status: 'deferred', reason: error.code ?? 'VERIFIED_MERGE_MANAGED_UNAVAILABLE' } };
    }
  }
  return result;
}

export async function blockExitedManagedCoding(db, task, runId) {
  return db.query(`UPDATE tasks t SET status='blocked', blocked_reason='managed_coding_worker_exited', blocked_at=NOW(),
        blocked_until=NULL, error_message=COALESCE(t.error_message,'managed_coding_worker_exited'), updated_at=NOW()
        WHERE t.id=$1 AND t.status='in_progress' AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz
          AND t.blocked_reason IS NULL AND t.blocked_at IS NULL AND t.blocked_until IS NULL
          AND t.payload->>'current_run_id'=$4 AND t.result->'ship_candidate' IS NULL AND t.pr_url IS NULL
          AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
          AND NOT EXISTS (SELECT 1 FROM task_runs x WHERE x.task_id=t.id AND x.run_id<>$4
            AND (x.ended_at IS NULL OR x.status NOT IN ('success','failed','timeout','cancelled')))
          AND NOT EXISTS (SELECT 1 FROM callback_queue x WHERE x.task_id=t.id AND x.processed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM projection_commands x WHERE x.entity_id=t.id
            AND x.entity_type='tasks' AND x.command_type='cancel_requested')
          AND NOT EXISTS (SELECT 1 FROM task_events x WHERE x.task_id=t.id AND x.event_type IN
            ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
          AND NOT EXISTS (SELECT 1 FROM task_leases x WHERE x.task_id=t.id AND x.released_at IS NULL
            AND (x.claimer IS DISTINCT FROM t.claimed_by OR x.claimed_at IS DISTINCT FROM t.claimed_at))`,
      [task.id, task.claimed_by, task.claimed_at, runId]);
}
