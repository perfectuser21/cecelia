import { isDeepStrictEqual } from 'node:util';
import { transaction } from '../execution-directory/store.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { assertCanvasRouteEvidence, lockCanvasSource, readCanvasRoute, readCanvasSourceSlice } from './canvas-batch-source.js';
import {
  CANVAS_MIGRATION_EVIDENCE, CANVAS_REQUEST_UUID, CANVAS_SOURCE_EDGES, CANVAS_SOURCE_VERSIONS, canvasSourceFailure,
} from './canvas-batch-source-policy.js';
import { validClaimEpoch } from './task-lease-finish.js';

export async function readCanvasTaskMigrationContext(db, taskId) {
  if (!CANVAS_REQUEST_UUID.test(taskId)) throw canvasSourceFailure('canvas_task_migration_input_invalid', 400);
  const route = await readCanvasRoute(db, taskId);
  if (!route?.canvas_history) throw canvasSourceFailure('canvas_task_not_found', 404);
  const version = CANVAS_SOURCE_VERSIONS.find(candidate => candidate.identity.revision === route.payload_base_sha);
  if (!version) throw canvasSourceFailure('canvas_source_route_mismatch');
  assertCanvasRouteEvidence(route, { source_revision: version.identity.revision, policy_sha256: version.digest });
  return {
    task_id: taskId, claimed_by: route.claimed_by, claim_epoch: route.claim_epoch,
    executor_kind: route.executor_kind, status: route.status, routing_receipt_id: route.receipt_id,
    branch: route.payload_branch, base_sha: route.payload_base_sha,
  };
}

export async function migrateClaimedCanvasTask(pool, taskId, input) {
  const { request_id, expected_claimer, expected_claim_epoch, expected_receipt_id, branch } = input ?? {};
  if (![taskId, request_id, expected_receipt_id].every(value => typeof value === 'string' && CANVAS_REQUEST_UUID.test(value))
    || typeof expected_claimer !== 'string' || !expected_claimer.trim() || expected_claimer.length > 200
    || !validClaimEpoch(expected_claim_epoch) || !isCanonicalTaskBranch(branch)
    || !isDeepStrictEqual(input, { request_id, expected_claimer, expected_claim_epoch, expected_receipt_id, branch })) {
    throw canvasSourceFailure('canvas_task_migration_input_invalid', 400);
  }

  try {
    return await transaction(pool, async db => {
      const { rows: [task] } = await db.query(
        `SELECT status, claimed_by, claimed_at=$2::timestamptz AS claim_matches, executor_kind, payload
           FROM tasks WHERE id=$1 FOR UPDATE`, [taskId, expected_claim_epoch],
      );
      if (!task) throw canvasSourceFailure('canvas_task_not_found', 404);
      if (!['queued', 'in_progress'].includes(task.status) || task.claimed_by !== expected_claimer
        || task.claim_matches !== true || task.executor_kind !== 'headed-session'
        || task.payload?.headed_takeover || task.payload?.current_run_id) {
        throw canvasSourceFailure('canvas_task_migration_claim_conflict');
      }
      await lockCanvasSource(db);
      const slice = await readCanvasSourceSlice(db);
      const edge = CANVAS_SOURCE_EDGES.find(({ to }) => to.version === slice.source_version);
      if (!edge) throw canvasSourceFailure('canvas_task_migration_source_not_advanced');
      const route = await readCanvasRoute(db, taskId);
      const replay = route?.evidence?.[CANVAS_MIGRATION_EVIDENCE];
      if (replay?.request_id === request_id) {
        if (!isDeepStrictEqual(replay, input) || route.payload_base_sha !== slice.source_revision) {
          throw canvasSourceFailure('canvas_task_migration_receipt_conflict');
        }
        assertCanvasRouteEvidence(route, slice);
        return { replayed: true, task_id: taskId, routing_receipt_id: route.receipt_id };
      }
      if (route?.receipt_id !== expected_receipt_id || route.payload_base_sha === slice.source_revision) {
        throw canvasSourceFailure('canvas_task_migration_receipt_conflict');
      }
      assertCanvasRouteEvidence(route, {
        source_revision: edge.from.identity.revision, policy_sha256: edge.from.digest,
      });

      const evidence = {
        ...route.evidence, branch, base_sha: slice.source_revision,
        canvas_source_slice: slice.policy_sha256, [CANVAS_MIGRATION_EVIDENCE]: input,
      };
      const { rows: [successor] } = await db.query(
        `INSERT INTO work_routing_receipts
           (task_id,source,source_id,work_kind,change_kind,pipeline,canonical_task_type,
            default_execution_profile,execution_profile_override,repo,map_scope,impact_contract_required,
            orchestrator,router_version,route_reason,evidence,map_scope_validation_version,direct_contract_seed,
            supersedes_receipt_id,anchor_generation)
         SELECT task_id,source,source_id,work_kind,change_kind,pipeline,canonical_task_type,
                default_execution_profile,execution_profile_override,repo,map_scope,impact_contract_required,
                orchestrator,router_version,route_reason,$2,map_scope_validation_version,direct_contract_seed,
                id,anchor_generation+1
           FROM work_routing_receipts WHERE id=$1 RETURNING id`,
        [expected_receipt_id, evidence],
      );
      await db.query(
        `UPDATE tasks SET payload=payload || $2::jsonb, updated_at=now(), row_version=row_version+1 WHERE id=$1`,
        [taskId, { routing_receipt_id: successor.id, branch, base_sha: slice.source_revision }],
      );
      return { replayed: false, task_id: taskId, routing_receipt_id: successor.id };
    });
  } catch (error) {
    if (error.code === '23505') throw canvasSourceFailure('canvas_task_migration_receipt_conflict');
    throw error;
  }
}
