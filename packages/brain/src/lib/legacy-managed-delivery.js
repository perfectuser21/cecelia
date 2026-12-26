import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';

const source = `
  FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
  WHERE t.status='in_progress' AND t.task_type='codex_dev' AND t.executor_kind='external-worker'
    AND t.payload @> '{"director_request":true}' AND t.result->'ship_candidate' IS NOT NULL
    AND r.status='running' AND r.ended_at IS NULL
    AND jsonb_typeof(r.result->'managed_coding_exit')='object'
    AND NOT (r.result->'managed_coding_exit' ?| ARRAY['schema_version','status'])
    AND EXISTS (SELECT 1 FROM task_events x JOIN task_events e ON e.task_id=x.task_id
      WHERE x.task_id=t.id AND x.event_type='managed_coding_exit_reconciled'
        AND x.payload=r.result->'managed_coding_exit' AND x.created_at>=t.claimed_at
        AND e.event_type='managed_delivery_rejected' AND e.created_at>=x.created_at)
    AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id
      AND e.event_type='managed_delivery_rejected'
      AND e.payload->>'code' IS DISTINCT FROM 'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID')`;

const eligible = `
  AND NOT EXISTS (SELECT 1 FROM task_runs other WHERE other.task_id=t.id AND other.run_id IS DISTINCT FROM r.run_id
    AND (other.ended_at IS NULL OR other.status NOT IN ('success','failed','timeout','cancelled')))
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id
    AND e.event_type='legacy_managed_delivery_attempt' AND e.payload IS DISTINCT FROM
      jsonb_build_object('launch',r.context->'coding_launch','receipt',r.result->'managed_coding_exit',
        'candidate',t.result->'ship_candidate'))
  AND (SELECT COUNT(*) FROM task_events e WHERE e.task_id=t.id
    AND e.event_type='legacy_managed_delivery_attempt') < 3
  AND (SELECT COUNT(*) FROM task_events e WHERE e.task_id=t.id
    AND e.event_type='managed_delivery_rejected') <= 3
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id
    AND e.event_type IN ('legacy_managed_delivery_attempt','managed_delivery_deferred','managed_delivery_rejected')
    AND e.created_at > NOW() - interval '2 minutes')
  AND (SELECT COUNT(*) FROM task_events e WHERE e.task_id=t.id
    AND e.event_type='managed_delivery_deferred') < 10`;

export function createLegacyManagedDeliveryReaper({ inspect } = {}) {
  let cursor = null;
  return async pool => {
    const { rows } = await pool.query(`SELECT t.id,t.status,t.task_type,t.executor_kind,t.claimed_by,t.payload,t.result
      ${source} ${eligible} AND ($1::uuid IS NULL OR t.id>$1) ORDER BY t.id LIMIT 10`, [cursor]);
    cursor = rows.length === 10 ? rows.at(-1).id : null;
    if (!rows.length) return;
    const { reconcileVerifiedMerge } = await import('./verified-merge-reconciliation.js');
    const { hasCompleteCodingPathwayEvidence, independentReview } = await import('./coding-pathway-completion.js');
    const { usesShippingEvidence } = await import('./shipping-evidence.js');
    for (const row of rows) {
      try {
        if (!hasCompleteCodingPathwayEvidence(row)) continue;
        if (!usesShippingEvidence(row.result) && independentReview(row)?.verdict !== 'PASS') continue;
        await reconcileVerifiedMerge({ pool, taskId: row.id, managedDelivery: true, inspect, legacyCandidate: row.result.ship_candidate });
      } catch (error) {
        console.warn('[legacy-managed-delivery] 复核未完成', row.id, error.code ?? 'unavailable');
      }
    }
  };
}

async function reserve(pool, task, snapshot) {
  const { transaction } = await import('../execution-directory/store.js');
  return transaction(pool, async db => {
    const locked = await db.query(`SELECT t.id ${source} AND t.id=$1
      AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz AND t.payload=$4 AND t.result=$5
      AND r.context->'coding_launch'=$6 AND r.result->'managed_coding_exit'=$7 FOR UPDATE OF t,r`,
    [task.id, task.claimed_by, task.claimed_at, task.payload, task.result, snapshot.launch, snapshot.receipt]);
    if (locked.rowCount !== 1) return false;
    const attempt = await db.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
      SELECT t.id,'legacy_managed_delivery_attempt',$2::jsonb,NOW() ${source} AND t.id=$1 ${eligible}`,
    [task.id, snapshot]);
    return attempt.rowCount === 1;
  });
}

export async function recheckLegacyExit(pool, task, launch, receipt, inspect) {
  const candidate = task.result.ship_candidate;
  const identity = binding({ ...task, coding_launch: launch }, { allowCandidate: true });
  if (!identity || candidate.repo !== identity.repo || (Object.hasOwn(candidate, 'branch') && candidate.branch !== identity.branch)
    || Object.keys(receipt).length !== identityFields.length + 6) return null;
  const snapshot = { launch, receipt, candidate };
  if (!await reserve(pool, task, snapshot)) {
    const code = 'VERIFIED_MERGE_LEGACY_RECHECK_UNAVAILABLE';
    throw Object.assign(new Error(code), { code });
  }
  const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  const signed = await inspectRun({ pool, ...identity });
  if (signed?.schema_version !== 'fleet-coding-inspect/v1' || signed.status !== 'exited'
    || !identityFields.every(key => signed[key] === identity[key])
    || signed.exit_code !== receipt.exit_code || signed.signal !== receipt.signal) return null;
  return snapshot;
}

export async function legacyExitStillMatches(db, task, launch, receipt, snapshot) {
  if (!isDeepStrictEqual(snapshot, { launch, receipt, candidate: task.result.ship_candidate })) return false;
  const result = await db.query(`SELECT t.id ${source} AND t.id=$1
    AND EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id
      AND e.event_type='legacy_managed_delivery_attempt' AND e.payload=$2)`, [task.id, snapshot]);
  return result.rowCount === 1;
}
