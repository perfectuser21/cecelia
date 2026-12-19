import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { normalizeRepoHint } from '../work-router.js';
import { AUDIO_PLANNED_SOURCE as source, AUDIO_PLAN_ROUTING_VERSION } from './audio-source-plan-policy.js';
import { readTrustedAudioSourcePlan } from './audio-source-plan-registration.js';
import { isHeadedManual } from './dispatch-route.js';

const callerBrand = Symbol('audio plan caller');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const scope = [source.binding.capability_code];
const reservedFields = [
  'audio_source_plan', 'head', 'head_revision', 'head_sha', 'implementation_baseline',
  'freshness', 'freshness_evidence', 'projection', 'projection_digest', 'manifest_digest',
  'assertions', 'required_assertions', 'implementation_admitted', 'business_verified',
  'claimed_by', 'claimed_at', 'executor_kind', 'started_at', 'completed_at',
  'commander_protocol', 'foundation_request', 'headed_takeover',
  'dedup_by_notion_page', 'routing_receipt_id', 'work_kind', 'impact_contract_required', 'claim_epoch',
];

export function audioPlanFailure(code, status = 409) {
  return Object.assign(new Error(code), { code, status, statusCode: status });
}

export function isAudioPlanFailure(error) {
  return error?.status && error.code?.startsWith('audio_source_');
}

export function readAudioPlanCaller(req) {
  const expected = process.env.CECELIA_INTERNAL_TOKEN;
  const authorization = req.get('Authorization') ?? '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const supplied = Buffer.from(bearer || req.get('X-Internal-Token')?.trim() || '');
  const configured = Buffer.from(expected ?? '');
  const authorized = configured.length > 0 && supplied.length === configured.length
    && timingSafeEqual(supplied, configured);
  return Object.freeze({
    [callerBrand]: true,
    configured: Boolean(expected),
    authorized,
    actor: req.get('X-Session-Id'),
    scoped: req.get('X-Tenant-Id') !== undefined,
  });
}

export function isAudioPlanOwner(caller, claimer) {
  return caller?.[callerBrand] === true && caller.authorized && !caller.scoped
    && caller.actor === source.product.proposed_actor && claimer === caller.actor;
}

export function assertAudioPlanCaller(caller) {
  if (!caller?.[callerBrand]) throw audioPlanFailure('audio_source_auth_required', 401);
  if (!caller.configured) throw audioPlanFailure('audio_source_auth_not_configured', 503);
  if (!caller.authorized) throw audioPlanFailure('audio_source_auth_required', 401);
  if (caller.scoped) throw audioPlanFailure('audio_source_global_scope_required', 400);
  if (caller.actor !== source.product.proposed_actor) throw audioPlanFailure('audio_source_actor_mismatch', 403);
}

function exactKeys(value, keys) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validateAudioPlanPointer(pointer) {
  if (!exactKeys(pointer, ['request_id', 'plan_sha256'])
    || typeof pointer.request_id !== 'string' || !UUID.test(pointer.request_id)
    || typeof pointer.plan_sha256 !== 'string' || !SHA256.test(pointer.plan_sha256)) {
    throw audioPlanFailure('audio_source_plan_pointer_invalid', 400);
  }
  return { request_id: pointer.request_id, plan_sha256: pointer.plan_sha256 };
}

export function hasAudioPlanMarker(payload) {
  return Object.hasOwn(payload ?? {}, 'audio_source_plan');
}

export function assertAudioPlanStatusChange(task, status) {
  if (hasAudioPlanMarker(task?.payload)) {
    throw audioPlanFailure(status === 'in_progress'
      ? 'audio_source_atomic_claim_required' : 'audio_source_plan_status_unsupported');
  }
}

function hasReservedFields(input, allowPointer = false) {
  return reservedFields.some(key => !(allowPointer && key === 'audio_source_plan') && Object.hasOwn(input ?? {}, key));
}

export function readAudioPlanCreation(req) {
  const body = req.body ?? {};
  if (hasAudioPlanMarker(body.payload) || hasAudioPlanMarker(body.metadata)) {
    throw audioPlanFailure('audio_source_plan_pointer_invalid', 400);
  }
  if (!hasAudioPlanMarker(body)) return {};
  const caller = readAudioPlanCaller(req);
  assertAudioPlanCaller(caller);
  if (hasReservedFields(body, true) || hasReservedFields(body.payload) || hasReservedFields(body.metadata)
    || (body.status != null && body.status !== 'queued')
    || (body.mutation_intent != null && body.mutation_intent !== 'write')) {
    throw audioPlanFailure('audio_source_plan_request_invalid', 400);
  }
  return { pointer: validateAudioPlanPointer(body.audio_source_plan), caller };
}

export async function prepareAudioPlanRouting(db, request, caller) {
  if (hasAudioPlanMarker(request.metadata) || hasAudioPlanMarker(request.task?.payload)) {
    throw audioPlanFailure('audio_source_plan_pointer_invalid', 400);
  }
  if (!hasAudioPlanMarker(request)) return null;
  assertAudioPlanCaller(caller);
  const pointer = validateAudioPlanPointer(request.audio_source_plan);
  if (normalizeRepoHint(request.repo_hint) !== source.repo
    || request.task?.project_id !== source.product.project_id
    || request.base_sha !== source.baseline.revision
    || !isDeepStrictEqual(request.map_scope_hint, scope)
    || !isCanonicalTaskBranch(request.branch)
    || request.source !== 'api' || request.mutation_intent !== 'write'
    || request.requested_task_type !== 'dev' || request.declared_change_kind !== 'capability_change'
    || request.execution_profile_override_request != null
    || (request.task.status ?? 'queued') !== 'queued'
    || request.task.executor_kind != null || request.task.claimed_by != null
    || request.task.claimed_at != null
    || request.kernel_continuation != null
    || hasReservedFields(request.metadata) || hasReservedFields(request.task.payload)
    || [request.metadata, request.task.payload].some(payload => payload?.mode === 'headless'
      || (payload?.orchestrator != null && payload.orchestrator !== 'headed-session')
      || (payload?.tenant_id != null && payload.tenant_id !== 'default')
      || [payload?.repo, payload?.base_repo].some(repo => repo != null && normalizeRepoHint(repo) !== source.repo)
      || [payload?.branch, payload?.pr_branch].some(branch => branch != null && branch !== request.branch)
      || (payload?.base_sha != null && payload.base_sha !== request.base_sha)
      || (payload?.map_scope != null && !isDeepStrictEqual(payload.map_scope, scope)))
    || !isHeadedManual({ ...request.metadata, ...request.task.payload })) {
    throw audioPlanFailure('audio_source_plan_route_mismatch');
  }
  await readTrustedAudioSourcePlan(db, pointer, { lock: true });
  return pointer;
}

export function isAudioPlanRoute(route) {
  return Boolean(route?.audio_plan_history || route?.audio_source_plan_id || route?.payload_has_audio_plan
    || route?.map_scope_validation_version === AUDIO_PLAN_ROUTING_VERSION);
}

export async function assertAudioPlanRoute(db, route, pointer) {
  if (!route || route.audio_source_plan_id !== pointer.request_id
    || route.map_scope_validation_version !== AUDIO_PLAN_ROUTING_VERSION
    || !isDeepStrictEqual(route.payload_audio_source_plan, pointer)
    || !isDeepStrictEqual(route.evidence?.audio_source_plan, pointer)
    || route.receipt_id !== route.payload_receipt_id
    || route.repo !== source.repo || route.payload_repo !== source.repo
    || route.task_project_id !== source.product.project_id || route.task_type !== 'dev'
    || route.pipeline !== 'headed_development' || !route.impact_contract_required
    || route.executor_kind !== 'headed-session' || !isDeepStrictEqual(route.map_scope, scope)
    || !isCanonicalTaskBranch(route.payload_branch) || route.payload_branch !== route.evidence.branch
    || route.payload_base_sha !== source.baseline.revision || route.evidence.base_sha !== source.baseline.revision) {
    throw audioPlanFailure('audio_source_plan_route_mismatch');
  }
  return readTrustedAudioSourcePlan(db, pointer);
}

export async function assertNoAudioPlanImplementationRoute(db, taskId) {
  const { rowCount } = await db.query(
    'SELECT 1 FROM work_routing_receipts WHERE task_id=$1 AND audio_source_plan_id IS NOT NULL',
    [taskId],
  );
  if (rowCount) throw audioPlanFailure('audio_source_implementation_required');
}

export async function assertAudioPlanClaim(db, route, executorKind, claim) {
  if (!claim?.start) throw audioPlanFailure('audio_source_atomic_claim_required');
  assertAudioPlanCaller(claim.caller);
  if (executorKind !== 'headed-session') throw audioPlanFailure('audio_source_executor_mismatch', 403);
  if (!isAudioPlanOwner(claim.caller, claim.claimer)) throw audioPlanFailure('audio_source_actor_mismatch', 403);
  await assertAudioPlanRoute(db, route, validateAudioPlanPointer(route.evidence?.audio_source_plan));
}

export async function evaluateAudioPlan(db, taskId, route, input, caller) {
  assertAudioPlanCaller(caller);
  if (!exactKeys(input, ['audio_source_plan', 'base_revision', 'planned_paths', 'claim_epoch'])
    || typeof input.claim_epoch !== 'string') {
    throw audioPlanFailure('audio_source_plan_evaluation_invalid', 400);
  }
  const pointer = validateAudioPlanPointer(input.audio_source_plan);
  const receipt = await assertAudioPlanRoute(db, route, pointer);
  if (route.status !== 'in_progress' || route.claimed_by !== caller.actor || route.claim_epoch !== input.claim_epoch) {
    throw audioPlanFailure('audio_source_plan_claim_mismatch');
  }
  const plannedPaths = receipt.plan.paths.map(item => item.path);
  if (input.base_revision !== receipt.plan.baseline.revision
    || !Array.isArray(input.planned_paths) || input.planned_paths.length !== plannedPaths.length
    || !plannedPaths.every(path => input.planned_paths.includes(path))) {
    throw audioPlanFailure('audio_source_plan_scope_mismatch');
  }
  const { rowCount } = await db.query(
    `SELECT 1 FROM task_leases WHERE task_id=$1 AND claimer=$2
       AND source='claim' AND released_at IS NULL AND claimed_at=$3::timestamptz
       AND lease_until > clock_timestamp() FOR SHARE`,
    [taskId, caller.actor, route.claim_epoch],
  );
  if (!rowCount) throw audioPlanFailure('audio_source_plan_claim_mismatch');
  return {
    phase: 'planned',
    task_id: taskId,
    audio_source_plan: pointer,
    routing_receipt_id: route.receipt_id,
    actor: caller.actor,
    claim_epoch: route.claim_epoch,
    project_id: receipt.plan.product.project_id,
    repo: receipt.plan.repo,
    base_revision: receipt.plan.baseline.revision,
    branch: route.payload_branch,
    binding: receipt.plan.binding,
    planned_paths: plannedPaths,
    implementation_admitted: false,
    business_verified: false,
  };
}

export async function bindAudioPlanRouting(client, decision, audioPlan, existing) {
  if (decision.pipeline !== 'headed_development' || decision.canonical_task_type !== 'dev') {
    throw audioPlanFailure('audio_source_plan_route_mismatch');
  }
  decision = { ...decision, evidence: { ...decision.evidence, audio_source_plan: audioPlan } };
  if (!existing.rows[0]) {
    const samePlan = await client.query(
      `SELECT r.id AS routing_receipt_id, r.task_id, to_jsonb(r) AS persisted_receipt, t.*
         FROM work_routing_receipts r JOIN tasks t ON t.id=r.task_id
        WHERE r.audio_source_plan_id=$1`,
      [audioPlan.request_id],
    );
    existing.rows = samePlan.rows;
  }
  return decision;
}
