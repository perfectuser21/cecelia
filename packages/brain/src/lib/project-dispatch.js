import { F1_RESOLVER } from '../workflow-foundation/director-scope.js';
import { deterministicScriptSql } from './code-script-policy.js';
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

const directorScoped = `t.payload->>'base_repo' = 'perfectuser21/cecelia'
  AND t.payload->>'base_ref' = 'refs/heads/main'
  AND t.payload#>>'{director_coding_scope,status}' = 'frozen'
  AND EXISTS (SELECT 1 FROM work_routing_receipts dr WHERE dr.task_id=t.id
    AND dr.id::text=t.payload->>'routing_receipt_id'
    AND dr.evidence->'director_coding_scope'=t.payload->'director_coding_scope'
    AND dr.evidence->>'base_repo'=t.payload->>'base_repo'
    AND dr.evidence->>'base_ref'=t.payload->>'base_ref')`;
const f1Bound = alias => `(${alias}.payload#>>'{director_coding_scope,resolver}' = '${F1_RESOLVER}'
  OR EXISTS (SELECT 1 FROM work_routing_receipts f1 WHERE f1.task_id=${alias}.id
    AND f1.evidence#>>'{director_coding_scope,resolver}' = '${F1_RESOLVER}'))`;
const scoped = `t.task_type = 'codex_dev' AND (${f1Bound('t')} OR (t.project_id IS NOT NULL
  AND (t.payload->'registered_coding' = 'true'::jsonb OR t.payload->>'base_repo' = '${WORKSPACE_REPO}'
    OR (${directorScoped}))))`;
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

async function reserveCodingSeat(db, limit) {
  // 锁与读占用分成两条语句，让等待者在前一笔认领提交后取得新快照。
  const { MANAGED_CODING_LIVE_SQL } = await import('./slot-ownership-count.js');
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('managed_coding_dispatch',0))");
  const { rows: [usage] } = await db.query(`SELECT COUNT(*) FROM tasks WHERE (${MANAGED_CODING_LIVE_SQL})
    OR (task_type='codex_dev' AND claimed_by IS NOT NULL AND
      (status='queued' OR (status='in_progress' AND executor_kind IS NULL)))`);
  return Number(usage?.count) < limit;
}

export async function claimDispatchCandidate(pool, candidate, claimerId, { toonflow, workspace, codeOnly, codingLimit, directed = false } = {}) {
  const project = !codeOnly && candidate.project_id != null;
  const sample = codeOnly && candidate.payload?.node_onboarding?.mode === 'sample';
  const coding = candidate.task_type === 'codex_dev' && codingLimit !== undefined;
  const checkPayload = project || toonflow || workspace || sample || coding;
  const params = [claimerId, candidate.id];
  if (checkPayload) params.push(candidate.payload);
  const excludedTypesIdx = params.push([...TICK_DISPATCH_EXCLUDED]);
  if (project) params.push(candidate.project_id, candidate.task_type);
  const directedGuard = directed ? `AND xmin::text = $${params.push(candidate.dispatch_row_version)}
       AND claimed_at IS NULL AND executor_kind IS NULL
       AND NOT EXISTS (SELECT 1 FROM task_leases WHERE task_id=$2 AND released_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=$2)
       AND NOT EXISTS (SELECT 1 FROM initiative_runs WHERE current_task_id=$2 OR initiative_id=$2)` : '';
  const claim = db => db.query(
    `UPDATE tasks SET claimed_by = $1, claimed_at = NOW()
     WHERE id = $2 AND status = 'queued'${checkPayload ? ' AND payload IS NOT DISTINCT FROM $3::jsonb' : ''}
       ${project ? 'AND project_id = $5 AND task_type = $6' : codeOnly ? '' : 'AND project_id IS NULL'}
       ${!project && candidate.task_type === 'codex_dev' ? `AND ${f1Bound('tasks')} IS NOT TRUE` : ''}
       ${sample ? `AND ${deterministicScriptSql('tasks')}` : ''}
       ${coding ? "AND task_type='codex_dev'" : ''} ${directedGuard}
       AND ${tickTaskOwnershipSql('tasks', excludedTypesIdx)}
       AND xmin = (SELECT observed.xmin FROM tasks observed WHERE observed.id = $2)
       AND NOT ${nativeAgentOwnerSql('tasks.id')}
     RETURNING id, claimed_at::text AS claim_stamp, xmin::text AS claim_version`, params);
  if (!project && !coding) return claim(pool);

  const denied = { rows: [], rowCount: 0 };
  if (typeof pool.connect !== 'function' || typeof pool.release === 'function') return denied;
  const conflict = new Error('project_dispatch_conflict');
  try {
    return await transaction(pool, async db => {
      if (coding && !await reserveCodingSeat(db, codingLimit)) return denied;
      if (!project) return claim(db);
      const { rows: [gate] } = await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('project_dispatch:' || $1::uuid::text, 0)) AS acquired",
        [candidate.project_id]);
      if (!gate?.acquired) return denied;
      const result = await claim(db);
      if (!result.rows.length) return denied;
      const { rows: [fields] } = await db.query(`
        SELECT ${projectDispatchFields} FROM tasks t
        WHERE t.id=$1 AND t.project_id=$2 AND t.status='queued' AND t.claimed_by=$3
          AND t.task_type=$4 AND t.payload IS NOT DISTINCT FROM $5::jsonb`,
      [candidate.id, candidate.project_id, claimerId, candidate.task_type, candidate.payload]);
      if (!fields || !await projectAllowsDispatch(db, candidate, fields, true)) throw conflict;
      return result;
    });
  } catch (error) {
    if (error === conflict) return denied;
    throw error;
  }
}
