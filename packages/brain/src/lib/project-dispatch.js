import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { transaction } from '../execution-directory/store.js';
import { nativeAgentOwnerSql } from './native-agent-authority.js';
import { TICK_DISPATCH_EXCLUDED } from './task-type-registry.js';
import { tickTaskOwnershipSql } from './tick-task-ownership.js';
import { projectOccupantSql, exitCheckIdOrNullSql, allPeersExited } from './project-slot.js';

const { TOONFLOW, WORKSPACE_REPO } = managed;

function toonflowManagedCandidateSql(alias) {
  return `COALESCE((${alias}.task_type = 'codex_dev'
    AND ${alias}.payload->>'repo' = '${TOONFLOW.registry}'
    AND ${alias}.payload->>'base_repo' = '${TOONFLOW.repo}'
    AND ${alias}.payload->>'work_kind' = 'coding_mutation'
    AND ${alias}.payload->'map_scope' = '${JSON.stringify([TOONFLOW.scope])}'::jsonb), false)`;
}

const scoped = `t.project_id IS NOT NULL AND t.task_type = 'codex_dev'
  AND (t.payload->'registered_coding' = 'true'::jsonb OR t.payload->>'base_repo' = '${WORKSPACE_REPO}')`;
const toonflow = toonflowManagedCandidateSql('t');
export const projectDispatchFields = `${toonflow} AS needs_toonflow_route, (${scoped}) AS needs_scoped_route,
  CASE WHEN t.project_id IS NULL OR (${scoped}) THEN '{}'::uuid[] ELSE ARRAY(
    SELECT ${exitCheckIdOrNullSql('t2')} FROM tasks t2
    WHERE t2.project_id = t.project_id AND ${projectOccupantSql('t2')} AND t2.id != t.id
      AND (NOT ${toonflow} OR ${toonflowManagedCandidateSql('t2')})
  ) END AS project_peers`;

export async function projectAllowsDispatch(db, task, fields, lock = false) {
  if (fields.needs_scoped_route) {
    const { canDispatchManagedProjectTask } = await import('./managed-project-dispatch.js');
    if (!await canDispatchManagedProjectTask(db, task, lock)) return false;
  } else if (fields.project_peers?.length && !await allPeersExited(db, fields.project_peers, lock)) return false;

  if (fields.needs_toonflow_route) {
    const { assertManagedToonflowRoute } = await import('./canvas-batch-source.js');
    try {
      await assertManagedToonflowRoute(db, task);
    } catch (error) {
      if (error.code === 'canvas_source_route_mismatch') return false;
      throw error;
    }
  }
  return true;
}

export async function claimDispatchCandidate(pool, candidate, claimerId, { toonflow, workspace, codeOnly } = {}) {
  const params = [claimerId, candidate.id];
  if (toonflow || workspace) params.push(candidate.payload);
  const excludedTypesIdx = params.push([...TICK_DISPATCH_EXCLUDED]);
  const claim = db => db.query(
    `UPDATE tasks SET claimed_by = $1, claimed_at = NOW()
     WHERE id = $2 AND status = 'queued'${toonflow || workspace ? ' AND payload IS NOT DISTINCT FROM $3::jsonb' : ''}
       ${!codeOnly && candidate.project_id == null ? 'AND project_id IS NULL' : ''}
       AND ${tickTaskOwnershipSql('tasks', excludedTypesIdx)}
       AND xmin = (SELECT observed.xmin FROM tasks observed WHERE observed.id = $2)
       AND NOT ${nativeAgentOwnerSql('tasks.id')}
     RETURNING id, claimed_at::text AS claim_stamp`, params);
  if (codeOnly || candidate.project_id == null) return claim(pool);

  return transaction(pool, async db => {
    const denied = { rows: [], rowCount: 0 };
    const { rows: [gate] } = await db.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('project_dispatch:' || $1::text, 0)) AS acquired",
      [candidate.project_id]);
    if (!gate?.acquired) return denied;
    const { rows: [fields] } = await db.query(`
      SELECT ${projectDispatchFields} FROM tasks t
      WHERE t.id=$1 AND t.project_id=$2 AND t.status='queued' AND t.claimed_by IS NULL
        AND t.task_type=$3 AND t.payload IS NOT DISTINCT FROM $4::jsonb
      FOR UPDATE OF t SKIP LOCKED`, [candidate.id, candidate.project_id, candidate.task_type, candidate.payload]);
    if (!fields || !await projectAllowsDispatch(db, candidate, fields, true)) return denied;
    return claim(db);
  });
}
