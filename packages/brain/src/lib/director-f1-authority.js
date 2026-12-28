import { isDeepStrictEqual } from 'node:util';
import { digest } from '../orchestrator/commander-decision.js';
import { directorCodingAdmission, directorRequestOptions } from '../workflow-foundation/director.js';
import { f1ScopedBranch } from '../workflow-foundation/director-f1-domains.js';
import { resolveF1Scope } from '../workflow-foundation/director-f1.js';
import { validF1Projection } from './director-f1-projection-integrity.js';

export async function currentF1Scope(db, task, route) {
  return currentF1ScopeInternal(db, task, route, null);
}

export async function currentBlockedResumeF1Scope(db, task, route, identity) {
  if (!identity?.runId || !identity?.claimer || !identity?.claimEpoch) return null;
  return currentF1ScopeInternal(db, task, route, identity);
}

async function currentF1ScopeInternal(db, task, route, identity) {
  if (typeof db.totalCount === 'number' && typeof db.connect === 'function') {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const scope = await currentF1ScopeInternal(client, task, route, identity);
      await client.query('COMMIT');
      return scope;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  if (route?.source !== 'api' || route.task_id !== task.id || !isDeepStrictEqual(route.map_scope, ['F1'])) return null;
  const { rows: [row] } = await db.query(`SELECT t.area_id,t.project_id,t.title,t.description,t.payload
    FROM tasks t WHERE t.id=$1 AND t.project_id=$2 AND t.task_type='codex_dev'
      AND ${identity ? `t.status='blocked' AND t.blocked_reason='managed_coding_worker_exited'
        AND t.claimed_by=$3 AND t.claimed_at=$4::timestamptz AND t.payload->>'current_run_id'=$5
        AND NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=t.id)
        AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
        AND NOT EXISTS (SELECT 1 FROM projection_commands c WHERE c.entity_id=t.id AND c.entity_type='tasks' AND c.command_type='cancel_requested')
        AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type IN ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
        AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id=t.id AND r.run_id=$5 AND r.status='failed' AND r.ended_at IS NOT NULL)` : "t.status IN ('queued','in_progress')"} AND t.prd_content IS NULL
      AND NOT EXISTS (SELECT FROM task_dependencies d LEFT JOIN tasks dep ON dep.id=d.to_task_id
        WHERE d.from_task_id=t.id AND d.edge_type='hard'
          AND (dep.status IS NULL OR dep.status NOT IN ('completed','cancelled','canceled')))
      AND NOT EXISTS (SELECT FROM harness_gap_dependencies g WHERE g.source_task_id=t.id AND g.status='pending')
    FOR ${task.status === 'in_progress' ? 'KEY SHARE' : 'SHARE'} OF t`, identity ? [task.id, task.project_id, identity.claimer, identity.claimEpoch, identity.runId] : [task.id, task.project_id]);
  if (!row) return null;
  const { area_id, project_id, title, description: goal, payload: p } = row;
  const request_id = p?.director_request_id;
  if (!request_id || p.director_request !== true || p.executor !== 'codex' || p.orchestrator !== 'codex-bridge'
    || p.routing_receipt_id !== route.id || route.source_id !== `director:${area_id}:${project_id}:${request_id}`
    || !isDeepStrictEqual(p.map_scope, route.map_scope) || !isDeepStrictEqual(p.depends_on, [])
    || !isDeepStrictEqual(p.director_coding_scope, route.evidence?.director_coding_scope)
    || p.repo !== route.repo || p.base_repo !== route.evidence?.base_repo || p.base_ref !== route.evidence?.base_ref
    || p.branch !== route.evidence?.branch || p.base_sha !== route.evidence?.base_sha) return null;
  if ((route.evidence?.director_model_selection || Object.hasOwn(p, 'director_request_options')) && (!route.evidence?.director_model_selection
    || ['model', 'reasoning_effort', 'coding_task_type'].some(key => route.evidence.director_model_selection[key] !== p[key]))) return null;
  const options = directorRequestOptions(p);
  if (!options) return null;
  const request = { kind: 'coding', request_id, area_id, project_id, title, goal, depends_on: p.depends_on, ...options };
  if (digest(request) !== p.director_request_hash
    || (p.director_coding_scope?.domain_version === 1 && p.branch !== f1ScopedBranch(request, p.director_coding_scope))) return null;
  const { grant } = await directorCodingAdmission(db, request, process.env, true);
  return verifiedF1Scope(db, request, grant, p.director_coding_scope);
}

async function verifiedF1Scope(db, request, grant, frozen) {
  const current = await resolveF1Scope(db, request, grant);
  if (isDeepStrictEqual(current, frozen)) return current && await validF1Projection(db, frozen, { allowLegacyExact:true }) ? frozen : null;
  if (!current || frozen?.domain_version !== 1 || typeof frozen.projection_run_id !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(frozen.projection_run_id)) return null;
  const historical = await resolveF1Scope(db, request, grant, { projectionRunId:frozen.projection_run_id });
  if (!isDeepStrictEqual(historical, frozen)) return null;
  const comparable = ({ projection_run_id: _run, projection_digest: _projection, manifest_version_id: _manifest, manifest_digest: _manifestDigest, digest: _scope, ...rest }) => rest;
  if (!isDeepStrictEqual(comparable(current), comparable(frozen))) return null;
  if (!await validF1Projection(db, frozen, { historical:true }) || !await validF1Projection(db, current)) return null;
  return frozen;
}
