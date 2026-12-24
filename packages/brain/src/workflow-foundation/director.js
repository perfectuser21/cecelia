import { z } from 'zod';
import { JOURNEY_ORGANIZATION_SQL } from '../lib/journey-organization.js';
import { getRelease, lockReleaseTarget } from '../lib/release-index.js';
import { requireFoundation, validateFoundationInput } from './contracts.js';
import { resolveFoundationRelease } from './registry.js';

const id = z.guid().toLowerCase();
const scope = z.strictObject({ area_id: id, project_id: id });
const page = scope.extend({
  limit: z.string().regex(/^\d+$/).pipe(z.coerce.number().int().min(1).max(50)).default(20),
  offset: z.string().regex(/^\d+$/).pipe(z.coerce.number().int().min(0).max(2_000_000_000)).default(0),
});
const binding = z.strictObject({
  workflow_id: z.uuid().toLowerCase(),
  release_id: z.uuid().toLowerCase(),
  goal_field: z.enum(['label', 'goal', 'query', 'topic', 'brief', 'text', 'instruction', 'prompt']).optional(),
});
const grants = scope.extend({
  expires_at: z.iso.datetime({ offset: true }),
  workflows: binding.array().refine(rows => new Set(rows.map(row => row.workflow_id)).size === rows.length),
  coding: z.strictObject({ map_node: z.string().trim().min(1).max(256) }).optional(),
  planning_workflow_id: id.optional(),
}).array();

function parse(schema, raw) {
  const result = schema.safeParse(raw);
  requireFoundation(result.success, 'director_input_invalid', 400);
  return result.data;
}

function projectGrant(env, { area_id, project_id }) {
  try {
    const rows = grants.parse(JSON.parse(env.DIRECTOR_PROJECT_ROUTES ?? '[]'))
      .filter(row => row.area_id === area_id && row.project_id === project_id);
    if (rows.length === 1) return rows[0];
  } catch {
    return null;
  }
  return null;
}

async function activeProject(db, { area_id, project_id }, lock = false) {
  const result = await db.query(`SELECT p.id FROM projects p JOIN areas a ON p.area_id=a.id
    WHERE p.id=$1 AND p.area_id=$2 AND p.status='active' AND a.archived=false
    ${lock ? 'FOR SHARE OF p,a' : ''}`, [project_id, area_id]);
  return result.rowCount === 1;
}

async function workflowRows(db, { area_id, workflow_id, limit, offset }) {
  return (await db.query(`SELECT w.id,w.key,w.name,w.channel,w.status,
      d.id AS current_definition_id,d.payload_sha256
    FROM workflows w JOIN capabilities c ON c.id=w.capability_id
    JOIN value_streams vs ON vs.id=c.parent_journey_id
    LEFT JOIN workflow_definition_versions d ON d.id=w.current_definition_version_id
      AND d.workflow_id=w.id AND d.payload->>'definition_scope' IS DISTINCT FROM 'consumer_evidence'
    WHERE (${JOURNEY_ORGANIZATION_SQL})#>>'{effective_area,id}'=$1
    ${workflow_id ? 'AND w.id=$2 FOR SHARE OF w,c,vs' : 'ORDER BY w.key,w.id LIMIT $2 OFFSET $3'}`,
  workflow_id ? [area_id, workflow_id] : [area_id, limit + 1, offset])).rows;
}

function writeDenial(env, grant) {
  if (env.DIRECTOR_INTAKE_WRITE !== '1') return 'write_disabled';
  if (!grant) return 'not_authorized';
  if (Date.parse(grant.expires_at) <= Date.now()) return 'grant_expired';
  return null;
}

async function assess(db, row, grant, goal) {
  if (!row) return { reason: 'not_authorized' };
  if (row.status !== 'active') return { reason: row.status === 'paused' ? 'workflow_paused' : 'workflow_retired' };
  if (!row.current_definition_id) return { reason: 'definition_missing' };
  const route = grant?.workflows.find(entry => entry.workflow_id === row.id);
  if (!route) return { reason: 'not_authorized' };
  const input = route.goal_field ? { [route.goal_field]: goal ?? '业务目标' } : {};
  try {
    if (goal !== undefined) {
      const release = await getRelease(db, route.release_id);
      await lockReleaseTarget(db, release.environment, release.target);
    }
    const fixed = await resolveFoundationRelease(db, route);
    if (fixed.release.environment !== 'production') return { reason: 'release_unavailable' };
    if (fixed.workflow.id !== row.current_definition_id || fixed.workflow.payload_sha256 !== row.payload_sha256) {
      return { reason: 'definition_stale' };
    }
    validateFoundationInput(fixed.runtime, input);
    return { reason: 'admitted', input, release_id: route.release_id };
  } catch (error) {
    return { reason: error.code === 'foundation_input_schema_mismatch' ? 'input_mismatch' : 'release_unavailable' };
  }
}

export async function directorCatalog(pool, query, env = process.env) {
  const request = parse(page, query);
  requireFoundation(await activeProject(pool, request), 'director_project_inactive', 403);
  const grant = projectGrant(env, request);
  const denial = writeDenial(env, grant);
  const rows = await workflowRows(pool, request);
  const workflows = await Promise.all(rows.slice(0, request.limit).map(async row => {
    const { reason } = await assess(pool, row, grant);
    const admitted = reason === 'admitted';
    return {
      id: row.id, key: row.key, name: row.name,
      category: /^[a-z][a-z0-9_]{0,63}$/.test(row.channel) ? row.channel : 'unknown',
      status: row.status, current_definition_id: row.current_definition_id,
      admitted, allowed: admitted && !denial, reason: admitted && denial ? denial : reason,
    };
  }));
  return { workflows, next_offset: rows.length > request.limit ? request.offset + request.limit : null };
}
