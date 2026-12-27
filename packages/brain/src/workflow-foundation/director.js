import { freezeDirectorScope } from './director-scope.js';
import { f1ScopedBranch } from './director-f1-domains.js';
import { isF1Request, isLegacyF1Request, resolveF1Scope } from './director-f1.js';
import { z } from 'zod';
import { requestDispatchWake } from '../lib/dispatch-wake.js';
import { JOURNEY_ORGANIZATION_SQL } from '../lib/journey-organization.js';
import { getRelease, lockReleaseTarget } from '../lib/release-index.js';
import { requireFoundation, validateFoundationInput } from './contracts.js';
import { digest } from '../orchestrator/commander-decision.js';
import { createRoutedTask, trustedDirectorCodingScope } from '../work-routing-store.js';
import { createFoundationTask, foundationTransaction, resolveFoundationRelease } from './registry.js';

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
const mapNode = z.string().trim().min(1).max(256);
const grants = scope.extend({
  expires_at: z.iso.datetime({ offset: true }),
  workflows: binding.array().refine(rows => new Set(rows.map(row => row.workflow_id)).size === rows.length),
  coding: z.strictObject({
    map_node: mapNode,
    request_map_nodes: z.record(id, mapNode).refine(rows => Object.keys(rows).length <= 100).optional(),
  }).optional(),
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
  if (!(Date.parse(grant.expires_at) > Date.now())) return 'grant_expired';
  return null;
}

export async function directorCodingAdmission(db, request, env = process.env, lock = false) {
  const scoped = { area_id: request.area_id, project_id: request.project_id ?? request.id };
  const grant = projectGrant(env, scoped);
  const denial = writeDenial(env, grant);
  if (denial) return { reason: denial, grant: null };
  if (!await activeProject(db, scoped, lock)) return { reason: 'project_inactive', grant: null };
  if (!grant.coding) return { reason: 'not_authorized', grant: null };
  return { reason: 'admitted', grant };
}

async function assess(db, row, grant, goal) {
  if (!row) return { reason: 'not_authorized' };
  if (row.status !== 'active') return { reason: row.status === 'paused' ? 'workflow_paused' : 'workflow_retired' };
  if (!row.current_definition_id) return { reason: 'definition_missing' };
  const route = grant?.workflows.find(entry => entry.workflow_id === row.id);
  if (!route) return { reason: 'not_authorized' };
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
    const field = route.goal_field;
    const schema = fixed.runtime.input_schema;
    if (field && (schema.properties?.[field]?.type !== 'string'
      || schema.required?.some(key => key !== field))) return { reason: 'input_mismatch' };
    const input = field ? { [field]: goal } : {};
    if (goal !== undefined || !field) validateFoundationInput(fixed.runtime, input);
    return { reason: 'admitted', input, release_id: route.release_id };
  } catch (error) {
    return { reason: error.code === 'foundation_input_schema_mismatch' ? 'input_mismatch' : 'release_unavailable' };
  }
}

export async function directorCatalog(pool, query, env = process.env) {
  const request = parse(page, query);
  requireFoundation(await activeProject(pool, request), 'director_project_inactive', 403);
  const grant = projectGrant(env, request);
  const rows = await workflowRows(pool, request);
  const workflows = await Promise.all(rows.slice(0, request.limit).map(async row => {
    const { reason } = await assess(pool, row, grant);
    const admitted = reason === 'admitted';
    const denial = writeDenial(env, grant);
    return {
      id: row.id, key: row.key, name: row.name,
      category: /^[a-z][a-z0-9_]{0,63}$/.test(row.channel) ? row.channel : 'unknown',
      status: row.status, current_definition_id: row.current_definition_id,
      admitted, allowed: admitted && !denial, reason: admitted && denial ? denial : reason,
    };
  }));
  return { workflows, next_offset: rows.length > request.limit ? request.offset + request.limit : null };
}

const requestFields = scope.extend({
  request_id: z.uuid().toLowerCase(),
  title: z.string().trim().min(1).max(160),
  goal: z.string().trim().min(1).max(2000),
});
const requestSchema = z.discriminatedUnion('kind', [
  requestFields.extend({ kind: z.literal('workflow'), workflow_id: id }),
  requestFields.extend({ kind: z.literal('coding'), depends_on: id.array().max(10).default([]),
    model: z.literal('gpt-6.1-terra').optional(), reasoning_effort: z.enum(['medium', 'high', 'xhigh']).optional(),
    coding_task_type: z.enum(['general', 'feature', 'bug_fix', 'refactor', 'test', 'review', 'ci_followup']).optional() }),
  requestFields.extend({ kind: z.literal('planning') }),
  requestFields.extend({ kind: z.literal('clarify') }),
]);

const effortConfig = z.partialRecord(z.enum(['general', 'feature', 'bug_fix', 'refactor', 'test', 'review', 'ci_followup']),
  z.enum(['medium', 'high', 'xhigh']));
function codingEffort(env, request) {
  try { return effortConfig.parse(JSON.parse(env.DIRECTOR_CODING_REASONING_BY_TYPE ?? '{}'))[request.coding_task_type ?? 'general'] ?? 'medium'; }
  catch { throw Object.assign(new Error('director_coding_effort_invalid'), { code: 'director_coding_effort_invalid' }); }
}
const optionSchema = z.strictObject({ model: z.literal('gpt-6.1-terra').optional(),
  reasoning_effort: z.enum(['medium', 'high', 'xhigh']).optional(),
  coding_task_type: z.enum(['general', 'feature', 'bug_fix', 'refactor', 'test', 'review', 'ci_followup']).optional() });
export function directorRequestOptions(payload) {
  const parsed = optionSchema.safeParse(payload?.director_request_options ?? {});
  if (!parsed.success || Object.entries(parsed.data).some(([key, value]) => payload[key] !== value)) return null;
  return parsed.data;
}
const unavailable = reason => ({ outcome: 'unavailable', reason });
const sourceId = ({ area_id, project_id, request_id }) => `director:${area_id}:${project_id}:${request_id}`;

async function existingRequest(db, request) {
  return (await db.query(`SELECT t.id,t.payload->>'director_request_hash' AS hash
    FROM work_routing_receipts r JOIN tasks t ON r.task_id=t.id
    WHERE r.source='api' AND r.source_id=$1 AND t.project_id=$2 AND t.area_id=$3
      AND t.payload->>'director_request_id'=$4`,
  [sourceId(request), request.project_id, request.area_id, request.request_id])).rows[0];
}

export async function directorTask(pool, query, requestId) {
  const project = parse(scope, query);
  requireFoundation(await activeProject(pool, project), 'director_project_inactive', 403);
  const task = await existingRequest(pool, { ...project, request_id: parse(requestFields.shape.request_id, requestId) });
  return { task_id: task?.id ?? null };
}

const machineDecision = '0eaa0f22-0366-44ce-a988-bec854665175';
const sourceDecision = '1e2175fc-4053-41f3-8b94-eb942a8a163d';
const personalRead = [
  /(?:原始?|发起|最初|指定)(?:的)?(?:工作区|会话|对话)|真人|人工|主理人|本人|发起人|亲自/,
  /(?:用户|人类|我).{0,10}(?:手动|确认|读|验收|复核|签收|查看|看过|核验|批准)/,
  /(?:禁止|不许|不得|不可|不允许|拒绝|禁用|无需|不要|不能|不接受|严禁).{0,8}(?:机器|自动|后台|代读|代签|代验)/,
  /original[_-]?(workspace|session)|human|manual(read|review|approval)|(?:no|without)(?:machine|auto)/i,
];
const approvals = {
  [machineDecision]: '84c66a87700759f1c400ce29487a302241a2c80213e921e6bf7255cadad0448b',
  [sourceDecision]: '4e4e6fdb849b03937df2f5b468820070e747b669fd4003148362668f2b1511c0',
};

export async function directorMachineScope(db, request, grant, scope) {
  const { area_id, project_id, request_id, title, goal } = request;
  if (project_id !== 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1' || area_id !== 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358'
    || grant?.coding?.map_node !== 'F1' || scope?.map_node !== 'F1'
    || (grant.coding.request_map_nodes?.[request_id] ?? 'F1') !== 'F1'
    || personalRead.some(rule => rule.test((title + goal).normalize('NFKC').replace(/\s+/g, '')))) return null;
  const { rows } = await db.query(`SELECT id,topic,decision,reason,to_jsonb(d)->>'author' AS author
    FROM decisions d WHERE id=ANY($1::uuid[]) AND status='active' AND superseded_by IS NULL
      AND to_jsonb(d)->>'made_by'='user' FOR SHARE`, [Object.keys(approvals)]);
  if (rows.length !== 2 || rows.some(({ id, ...entry }) => digest(entry) !== approvals[id])
    || !(Date.parse(grant.expires_at) > Date.now())) return null;
  return {
    schema_version: 1, decision_id: machineDecision, source_decision_id: sourceDecision,
    area_id, project_id, request_id, request_hash: digest(request), depends_on: request.depends_on, map_node: 'F1',
    expires_at: grant.expires_at, coding_hash: digest(grant.coding), scope_hash: digest(scope),
  };
}

export async function codingScope(db, request, grant) {
  if (!isF1Request(request) || (!isLegacyF1Request(request)
    && Object.hasOwn(grant.coding.request_map_nodes ?? {}, request.request_id))) {
    return resolveDirectorCodingScope(db, request, grant);
  }
  const result = await resolveF1Scope(db, request, grant);
  return result ?? (isLegacyF1Request(request) ? null : serialScope(grant, 'automatic_scope_unavailable'));
}

async function codingRequest(db, request, grant, context) {
  const depends_on = [...new Set(request.depends_on)];
  if (depends_on.length) {
    const dependencies = await db.query(`SELECT id FROM tasks WHERE id=ANY($1::uuid[])
      AND project_id=$2 AND (area_id=$3 OR area_id IS NULL) FOR SHARE`,
    [depends_on, request.project_id, request.area_id]);
    if (dependencies.rowCount !== depends_on.length) return unavailable('dependency_denied');
  }
  const directorScope = await codingScope(db, request, grant);
  if (!directorScope) return unavailable('not_authorized');
  const machine = await directorMachineScope(db, request, grant, directorScope);
  const routing = directorCodingRoutingRequest(request, grant, context, directorScope);
  const { model, reasoning_effort, coding_task_type } = routing.metadata;
  const routed = await createRoutedTask(db, routing, null,
    { transaction: 'existing', [trustedDirectorCodingScope]: { directorScope, machine, modelSelection: { model, reasoning_effort, coding_task_type } } });
  requireFoundation(!routed.deduplicated && routed.task.task_type === 'codex_dev'
    && routed.task.payload.orchestrator === 'codex-bridge', 'director_routing_invalid');
  return routed.task;
}

export function directorCodingRoutingRequest(request, grant, context, directorScope = null) {
  const depends_on = [...new Set(request.depends_on ?? [])];
  const resolved = directorScope ?? {
    status: 'serial', gap: 'request_binding_missing', map_node: grant.coding.map_node,
    resolver: 'director-exact-scope-v1',
  };
  return {
    source: 'api', source_id: context.sourceId, title: request.title, description: request.goal,
    ...(resolved.domain_version === 1 ? { branch: f1ScopedBranch(request, resolved) } : {}),
    requested_task_type: 'codex_dev', declared_change_kind: 'capability_change', mutation_intent: 'write',
    repo_hint: 'https://github.com/perfectuser21/cecelia', map_scope_hint: [resolved.map_node],
    metadata: { ...context.metadata, director_request: true, executor: 'codex', depends_on,
      model: request.model ?? 'gpt-6.1-terra', reasoning_effort: request.reasoning_effort ?? context.defaultEffort ?? 'medium',
      coding_task_type: request.coding_task_type ?? 'general',
      director_request_options: Object.fromEntries(['model', 'reasoning_effort', 'coding_task_type']
        .filter(key => request[key] !== undefined).map(key => [key, request[key]])),
      director_coding_scope: resolved },
    task: { ...context.task, status: 'queued' },
  };
}

function repositoryPath(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !/[\\\p{Cc}]/u.test(value)
    && value.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !segment.startsWith('-'));
}

function serialScope(grant, gap) {
  return { status: 'serial', gap, map_node: grant.coding.map_node, resolver: 'director-exact-scope-v1' };
}

async function resolveDirectorCodingScope(db, request, grant) {
  const bindings = grant.coding.request_map_nodes ?? {};
  const selected = bindings[request.request_id];
  if (!selected) return serialScope(grant, 'request_binding_missing');
  if (Object.values(bindings).filter(node => node === selected).length !== 1) {
    return serialScope(grant, 'request_map_node_shared');
  }
  const nodes = [...new Set(Object.values(bindings))].sort();
  const { rows } = await db.query(`SELECT mapping.scope_key,projection.id AS projection_run_id,
      projection.projection_digest,projection.manifest_version_id,projection.manifest_digest,
      node.node_key,node.node_type,node.attributes
    FROM map_scope_repositories mapping
    JOIN map_projection_runs projection ON projection.scope_key=mapping.scope_key AND projection.status='active'
    JOIN map_projection_nodes node ON node.run_id=projection.id AND node.node_key=ANY($1::text[])
    WHERE mapping.repo='cecelia' FOR SHARE OF mapping,projection,node`, [nodes]);
  const selectedRows = rows.filter(row => row.node_key === selected);
  if (!selectedRows.length) return serialScope(grant, 'map_node_missing');
  if (selectedRows.length !== 1) return serialScope(grant, 'map_node_ambiguous');
  const row = selectedRows[0];
  if (row.node_type !== 'capability') return serialScope(grant, 'map_node_not_capability');
  const exact = row.attributes?.exact_paths;
  const prefixes = row.attributes?.path_prefixes;
  if (!Array.isArray(prefixes) || prefixes.length) return serialScope(grant, 'path_prefixes_not_allowed');
  if (!Array.isArray(exact) || !exact.length) return serialScope(grant, 'exact_paths_missing');
  const exactPaths = [...new Set(exact)].sort();
  if (exactPaths.length !== exact.length || exactPaths.some(path => !repositoryPath(path))) {
    return serialScope(grant, 'exact_paths_unsafe');
  }
  for (const other of rows) {
    if (other.node_key === selected || other.node_type !== 'capability') continue;
    const otherExact = other.attributes?.exact_paths;
    const otherPrefixes = other.attributes?.path_prefixes;
    if (!Array.isArray(otherExact) || !otherExact.length || !Array.isArray(otherPrefixes) || otherPrefixes.length
      || otherExact.some(path => !repositoryPath(path))) continue;
    if (otherExact.some(path => exactPaths.includes(path))) return serialScope(grant, 'exact_paths_overlap');
  }
  return freezeDirectorScope(request, selected, exactPaths, row);
}

async function workflowRequest(db, request, grant, context) {
  const workflow_id = request.kind === 'workflow' ? request.workflow_id : grant.planning_workflow_id;
  if (!workflow_id || (request.kind === 'planning'
      && !grant.workflows.some(route => route.workflow_id === workflow_id && route.goal_field))) {
    return unavailable('planning_unavailable');
  }
  const [row] = await workflowRows(db, { ...request, workflow_id });
  const permission = await assess(db, row, grant, request.goal);
  if (permission.reason !== 'admitted') return unavailable(permission.reason);
  const { task } = await createFoundationTask(db, {
    workflow_id, release_id: permission.release_id, input: permission.input,
    title: request.title, idempotency_key: request.request_id,
  }, {
    transaction: db,
    director: { ...context, task: { ...context.task, delivery_type: 'behavior-change' } },
  });
  requireFoundation(task.task_type === 'workflow_dispatch', 'director_routing_invalid');
  return task;
}

export async function directorRequest(pool, raw, env = process.env) {
  const request = parse(requestSchema, raw);
  const { project_id, area_id, request_id, goal, title } = request;
  if (isF1Request(request) && request.kind !== 'coding') return unavailable('not_authorized');
  let grant = projectGrant(env, request);
  const denial = writeDenial(env, grant);
  if (denial) return unavailable(denial);
  const response = await foundationTransaction(pool, 'director-project:' + project_id, async db => {
    if (request.kind === 'coding') {
      const admission = await directorCodingAdmission(db, request, env, true);
      if (admission.reason !== 'admitted') return unavailable(admission.reason);
      grant = admission.grant;
    } else if (!await activeProject(db, request, true)) return unavailable('project_inactive');
    if (request.kind === 'clarify') return { outcome: 'clarify', reason: 'target_required' };
    const hash = digest(request);
    const existing = await existingRequest(db, request);
    if (existing) return existing.hash === hash
      ? { outcome: 'duplicate', task_id: existing.id, reason: 'already_submitted' }
      : unavailable('request_conflict');
    const matches = await db.query(`SELECT 1 FROM tasks WHERE project_id=$1 AND title=$2
      AND status IN ('queued','in_progress','blocked','paused') LIMIT 1`, [project_id, title]);
    if (matches.rowCount) return unavailable('request_conflict');
    const context = {
      sourceId: sourceId(request), goal,
      ...(request.kind === 'coding' ? { defaultEffort: codingEffort(env, request) } : {}),
      task: { project_id, area_id, trigger_source: 'manual' },
      metadata: { director_request_id: request_id, director_request_hash: hash },
    };
    const result = request.kind === 'coding'
      ? await codingRequest(db, request, grant, context)
      : await workflowRequest(db, request, grant, context);
    if (result.outcome === 'unavailable') return result;
    requireFoundation(result.status === 'queued' && result.project_id === project_id && result.area_id === area_id
      && result.payload.director_request_hash === hash, 'director_routing_invalid');
    requireFoundation(!writeDenial(env, grant), 'director_grant_expired');
    return { outcome: 'queued', reason: 'submitted', task_id: result.id };
  }).catch(error => {
    if (error.code === 'director_grant_expired') return unavailable('grant_expired');
    if (error.constraint === 'idx_tasks_dedup_active') return unavailable('request_conflict');
    if (['routing_map_scope_unresolved', 'routing_evidence_unavailable', 'routing_evidence_invalid',
      'repo_unknown', 'agent_repo_unsupported', 'no_executor_for_task_type'].includes(error.code ?? error.message)) {
      return unavailable('routing_unavailable');
    }
    throw error;
  });
  if (request.kind === 'coding' && response.outcome === 'queued') requestDispatchWake('task-created');
  return response;
}
