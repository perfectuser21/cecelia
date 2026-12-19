import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { audioPlanFailure, hasAudioPlanMarker } from '../lib/audio-source-plan-authority.js';
import { transaction } from '../execution-directory/store.js';
import { assertCanvasRouteEvidence, canvasStorageScopeFor, readCanvasRoute, readCanvasRoutingSlice } from '../lib/canvas-batch-source.js';
import { CANVAS_SOURCE, canvasSourceFailure, isCanvasRepository } from '../lib/canvas-batch-source-policy.js';

export const ACTIVE_DEDUP_STATUSES = ['queued', 'in_progress', 'blocked', 'paused'];

const recurrence = `payload = COALESCE(t.payload, '{}'::jsonb) || jsonb_build_object(
  'recurrence_requests', COALESCE((t.payload->>'recurrence_requests')::int, 0) + 1,
  'last_duplicate_request_at', NOW()
), updated_at = NOW()`;

export async function findTaskTitleMatch(pool, identity, request) {
  const { rows: [task] } = await pool.query(
    `WITH candidate AS (
       SELECT * FROM tasks WHERE title=$1 AND goal_id IS NOT DISTINCT FROM $2 AND project_id IS NOT DISTINCT FROM $3
        ORDER BY CASE WHEN status IN ('queued','in_progress','blocked','paused') THEN 0 ELSE 1 END, created_at DESC LIMIT 1
     ), touched AS (
       UPDATE tasks t SET ${recurrence}
         FROM candidate c
        WHERE t.id=c.id AND c.status IN ('queued','in_progress','blocked','paused')
          AND NOT $4::boolean AND c.payload->>'repo' IS DISTINCT FROM $5
          AND NOT COALESCE(c.payload ? 'audio_source_plan', false)
        RETURNING t.*
     )
     SELECT * FROM touched
     UNION ALL
     SELECT * FROM candidate WHERE status NOT IN ('queued','in_progress','blocked','paused')
       OR $4::boolean OR payload->>'repo'=$5 OR payload ? 'audio_source_plan'`,
    [...identity, isCanvasRepository(request.repo), CANVAS_SOURCE.scope_key],
  );
  return validateCanvasMatch(pool, task, request, true);
}

export async function readTaskTitleWinner(pool, identity, request) {
  const { rows: [task] } = await pool.query(
    `SELECT * FROM tasks WHERE title=$1 AND goal_id IS NOT DISTINCT FROM $2 AND project_id IS NOT DISTINCT FROM $3
       AND status IN ('queued','in_progress') ORDER BY created_at DESC LIMIT 1`, identity,
  );
  return validateCanvasMatch(pool, task, request, false);
}

async function validateCanvasMatch(pool, task, request, touch) {
  if (hasAudioPlanMarker(task?.payload) && ACTIVE_DEDUP_STATUSES.includes(task.status)) {
    throw audioPlanFailure('audio_source_plan_task_conflict');
  }
  if (!task || !ACTIVE_DEDUP_STATUSES.includes(task.status)
    || ![request.repo, task.payload?.repo].some(isCanvasRepository)) return task;
  if (managedRepositories.hasToonflowCodingScope(request.scope)) {
    if (!isCanvasRepository(request.repo) || request.headed) throw canvasSourceFailure('canvas_source_route_mismatch');
    return transaction(pool, async db => {
      const { rows: [current] } = await db.query('SELECT * FROM tasks WHERE id=$1 FOR NO KEY UPDATE', [task.id]);
      if (!current || !ACTIVE_DEDUP_STATUSES.includes(current.status)
        || !managedRepositories.matchesToonflowCodingRoute(await readCanvasRoute(db, current.id))
        || (request.base != null && request.base !== current.payload.base_sha)
        || (request.branch != null && request.branch !== current.payload.branch)) {
        throw canvasSourceFailure('canvas_source_route_mismatch');
      }
      if (!touch) return current;
      const { rows: [updated] } = await db.query(`UPDATE tasks t SET ${recurrence} WHERE id=$1 RETURNING *`, [current.id]);
      return updated;
    });
  }
  const storageScope = canvasStorageScopeFor(request.scope, request.base);
  if (!isCanvasRepository(request.repo) || !request.headed || (!storageScope
    && (!Array.isArray(request.scope) || request.scope.length !== 1 || request.scope[0] !== CANVAS_SOURCE.node_key))) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
  return transaction(pool, async db => {
    const { rows: [current] } = await db.query('SELECT * FROM tasks WHERE id=$1 FOR NO KEY UPDATE', [task.id]);
    if (!current || !ACTIVE_DEDUP_STATUSES.includes(current.status)) {
      throw canvasSourceFailure('canvas_source_route_mismatch');
    }
    const slice = await readCanvasRoutingSlice(db, storageScope, true);
    if (request.base !== slice.source_revision) throw canvasSourceFailure('canvas_source_revision_mismatch');
    const route = await readCanvasRoute(db, current.id);
    assertCanvasRouteEvidence(route, slice);
    if (request.branch != null && request.branch !== route.payload_branch) {
      throw canvasSourceFailure('canvas_source_route_mismatch');
    }
    if (!touch) return current;
    const { rows: [updated] } = await db.query(`UPDATE tasks t SET ${recurrence} WHERE t.id=$1 RETURNING *`, [current.id]);
    return updated;
  });
}
