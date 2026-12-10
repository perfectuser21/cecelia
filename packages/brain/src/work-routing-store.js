import managedRepositories from '../scripts/fleet-worker/managed-coding-repositories.cjs';
import { hasToonflowBootstrapScope, readToonflowMaster, resolveToonflowBootstrapBase, toonflowBootstrapRoutingEvidence, ToonflowBootstrapMasterError } from './lib/toonflow-coding-bootstrap.js';
import { assertCanvasRoutingSourceCurrent, canvasRoutingEvidence } from './lib/canvas-batch-source.js';
import { CANVAS_MIGRATION_EVIDENCE, isCanvasRepository } from './lib/canvas-batch-source-policy.js';
import {assertActiveDevelopmentTask} from './lib/task-type-registry.js';
import {assertLinuxPoolAuthority} from './linux-pool/task-authority.js';
import {assertGpuExecutionSupported} from './lib/gpu-execution-contract.js';
import {assertAppServerAuthority} from './app-server/task-authority.js';
import { assertJanitorAuthority } from './janitor-authority.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { routeWork } from './work-router.js';
import { assertInvestigationMapOwnership } from './lib/coding-investigation-relay.js';
import { continuationSourcePrefix, trustedInvestigationContinuation, investigationSourcePrefix, trustedCodingInvestigation } from './lib/coding-investigation-contract.js';
import { isCanonicalTaskBranch } from './orchestrator/workspace-spec.js';
import {
  assertRouteSnapshotLaunchAuthority,
  MAP_SCOPE_VALIDATION_VERSION,
} from './orchestrator/route-snapshot-authority.js';
import { REANCHOR_EVIDENCE_KEYS } from './orchestrator/preflight/base-sha-reanchor.js';
import { assertTaskKind, deriveTaskKind } from './lib/task-kind.js';
import { assertScriptPayloadForType } from './lib/script-task-spec.js';
import { assertTaskTypeHasExecutor, normalizeBorrowedTaskType } from './lib/dispatch-route.js';
import { getCachedConfig } from './task-type-config-cache.js';
import { assertGoalIsKeyResult } from './lib/goal-guard.js';
import {
  assertOwnerDecisionProtocol, openOwnerDecisionPendingAction, OWNER_DECISION_REASON,
} from './lib/owner-decision.js';
import { addTaskDependencies } from './lib/task-dependencies.js';

const { TOONFLOW, hasToonflowCodingScope, matchesToonflowCodingPayload } = managedRepositories;
const GIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]),
    );
  }
  return value;
}

const DIRECT_EXECUTION_PROFILES = new Set(['hotfix-v1', 'parameter-only-v1']);
const DIRECT_SEED_TITLE_MAX_BYTES = 4 * 1024;
const DIRECT_SEED_OBJECTIVE_MAX_BYTES = 64 * 1024;

function assertDirectSeedByteLimits(title, objective) {
  if (
    Buffer.byteLength(title, 'utf8') > DIRECT_SEED_TITLE_MAX_BYTES
    || Buffer.byteLength(objective, 'utf8') > DIRECT_SEED_OBJECTIVE_MAX_BYTES
  ) {
    const error = new Error('DIRECT_PROFILE_CONTRACT_SEED_SIZE_LIMIT');
    error.code = 'DIRECT_PROFILE_CONTRACT_SEED_SIZE_LIMIT';
    throw error;
  }
}

function normalizeDirectContractSeed(request, decision) {
  const executionProfile = decision.execution_profile_override
    ?? decision.default_execution_profile;
  if (decision.work_kind !== 'coding_mutation'
      || !DIRECT_EXECUTION_PROFILES.has(executionProfile)) return null;
  const title = String(request.title ?? '').trim();
  const objective = String(request.description ?? '').trim() || title;
  assertDirectSeedByteLimits(title, objective);
  return Object.freeze({
    contract_version: 'direct-profile-contract-seed/v1',
    title,
    objective,
    execution_profile: executionProfile,
  });
}

function repositoryRoot(repo, repositoryFacts) {
  const fact = repositoryFacts.find((candidate) => candidate.repo === repo);
  if (repo === 'cecelia' && process.env.REPO_ROOT) return process.env.REPO_ROOT;
  if (repo === 'zenithjoy-workspace' && process.env.REPO_ROOT_ZENITHJOY) {
    return process.env.REPO_ROOT_ZENITHJOY;
  }
  if (repo === 'zenithjoy-skills' && process.env.REPO_ROOT_ZENITHJOY_SKILLS) return process.env.REPO_ROOT_ZENITHJOY_SKILLS;
  return fact?.path || process.cwd();
}

export async function resolveCanonicalRoutingEvidence(request, repositoryFacts) {
  let branch = request.branch;
  if (branch == null) {
    const suffix = createHash('sha256').update(`${request.source}:${request.source_id}`).digest('hex').slice(0, 8);
    if (['zenithjoy-workspace', 'perfectuser21/zenithjoy-workspace'].includes(request.repo)) {
      const utcTimestamp = new Date().toISOString().slice(5, 16).replace(/\D/g, '');
      branch = `cp-${utcTimestamp}-route-${suffix}`;
    } else {
      branch = `cp-route-${request.source}-${suffix}`;
    }
  }
  let baseSha = request.base_sha ?? null;
  if (!baseSha) {
    try {
      baseSha = execFileSync(
        'git',
        ['rev-parse', '--verify', 'origin/main^{commit}'],
        {
          cwd: repositoryRoot(request.repo, repositoryFacts),
          encoding: 'utf8',
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
        },
      ).trim();
    } catch {
      const error = new Error('routing_evidence_unavailable');
      error.code = 'routing_evidence_unavailable';
      throw error;
    }
  }
  if (!isCanonicalTaskBranch(branch) || !GIT_SHA_PATTERN.test(baseSha)) {
    const error = new Error('routing_evidence_invalid');
    error.code = 'routing_evidence_invalid';
    throw error;
  }
  return Object.freeze({ branch, base_sha: baseSha });
}

export async function loadRepositoryFacts(client) {
  const result = await client.query(
    `SELECT scope_key, repo, adapter_config
       FROM map_scope_repositories
      ORDER BY scope_key, repo`,
  );
  return result.rows.map((row) => ({
    scope_key: row.scope_key,
    repo: row.repo,
    path: row.adapter_config?.path ?? null,
    aliases: [...new Set([...(Array.isArray(row.adapter_config?.aliases) ? row.adapter_config.aliases : []),
      ...(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.adapter_config?.source_repo || '')
        // 来源投影只引用物理仓；不能自动占用物理仓的调用别名。
        && [row.adapter_config.source_repo, row.adapter_config.source_repo.split('/')[1]].includes(row.repo)
        ? [row.adapter_config.source_repo, row.adapter_config.source_repo.split('/')[1], `https://github.com/${row.adapter_config.source_repo}.git`, `git@github.com:${row.adapter_config.source_repo}.git`] : []),
    ])],
  }));
}

async function assertMutationMapScopeResolvable(client, decision) {
  if (decision.work_kind !== 'coding_mutation' || isCanvasRepository(decision.repo)) return;
  if (!Array.isArray(decision.map_scope) || decision.map_scope.length === 0) {
    const error = new Error('routing_map_scope_unresolved');
    error.code = 'routing_map_scope_unresolved';
    throw error;
  }
  const result = await client.query(
    `WITH authoritative_scope AS (
       SELECT mapping.scope_key
         FROM map_scope_repositories AS mapping
        WHERE mapping.repo = $1
        FOR SHARE OF mapping
     ), requested(node_key) AS (
       SELECT UNNEST($2::text[])
     )
     SELECT requested.node_key
       FROM requested
       JOIN authoritative_scope ON TRUE
       JOIN map_projection_runs run
         ON run.scope_key = authoritative_scope.scope_key
        AND run.status = 'active'
       JOIN map_projection_nodes node
         ON node.run_id = run.id
        AND node.node_key = requested.node_key
        AND node.node_type IN (
          'value_stream','capability','crosscut','prerequisite','backbone','feature'
        )
      ORDER BY requested.node_key
      FOR SHARE OF run, node`,
    [decision.repo, decision.map_scope],
  );
  const resolved = new Set(result.rows.map((row) => row.node_key));
  if (decision.map_scope.some((nodeKey) => !resolved.has(nodeKey))) {
    const error = new Error('routing_map_scope_unresolved');
    error.code = 'routing_map_scope_unresolved';
    throw error;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 父任务校验：null 直通；非 uuid / 不存在 → 抛 parent_task_not_found（路由层映射 400）。 */
export async function resolveParentTaskId(client, raw) {
  if (raw == null || raw === '') return null;
  const id = String(raw).trim();
  if (!UUID_RE.test(id)) {
    const err = new Error('parent_task_not_found'); err.code = 'parent_task_not_found'; err.parent_task_id = id; throw err;
  }
  const { rows } = await client.query('SELECT id FROM tasks WHERE id = $1::uuid', [id]);
  if (!rows.length) {
    const err = new Error('parent_task_not_found'); err.code = 'parent_task_not_found'; err.parent_task_id = id; throw err;
  }
  return rows[0].id;
}

// 接班收据只改 REANCHOR_EVIDENCE_KEYS 这几个字段（任务 d9c405e2）；幂等比对时剔除，
// 避免重入撞 idempotency_conflict。过滤键来自 base-sha-reanchor.js 的共享常量，
// 与接班收据实际写入的字段保持单一来源，不在此处重复硬编码键名。
export function stripReanchorEvidence(evidence) {
  return Object.fromEntries(
    Object.entries(evidence ?? {}).filter(([key]) => key !== CANVAS_MIGRATION_EVIDENCE && !REANCHOR_EVIDENCE_KEYS.includes(key)),
  );
}

export async function createRoutedTask(db, request, repositoryFacts = null, options = {}) {
  const continuation = options[trustedInvestigationContinuation];
  if (String(request.source_id ?? '').startsWith(continuationSourcePrefix) && !(continuation
    && request.source === 'child' && request.source_id === continuationSourcePrefix + request.parent_task_id
    && request.requested_task_type === 'codex_dev' && request.mutation_intent === 'write')) {
    throw new Error('invalid_coding_investigation_source');
  }
  const investigation = options[trustedCodingInvestigation];
  if (String(request.source_id ?? '').startsWith(investigationSourcePrefix) && !(investigation
    && request.source === 'conversation' && request.requested_task_type === 'research'
    && request.mutation_intent === 'read_only' && investigation === request.metadata?.coding_investigation)) {
    throw new Error('invalid_coding_investigation_source');
  }
  assertGpuExecutionSupported(request.metadata);
  assertActiveDevelopmentTask({kernel_continuation: request.kernel_continuation, task_type: request.requested_task_type ?? request.task?.task_type, payload:{...(request.metadata || {}), ...(request.task?.payload || {})}});
  assertGpuExecutionSupported(request.task?.payload);
  assertJanitorAuthority(request, options);
  assertAppServerAuthority(request, options);
  assertLinuxPoolAuthority(request, options);
  const ownsTransaction = options.transaction !== 'existing';
  const client = ownsTransaction && typeof db.connect === 'function'
    ? await db.connect()
    : db;
  try {
    if (ownsTransaction) await client.query('BEGIN');
    const facts = repositoryFacts ?? await loadRepositoryFacts(client);
    // 借壳老形状归一（任务 0a70684f）：research+factory_dispatch → skill_factory_run；旧自主coding标记已在入口拒绝。
    // payload.requested_task_type 仍记调用方原值（下方取 request.requested_task_type），便于追溯。
    const borrowedPayload = { ...(request.metadata || {}), ...(request.task?.payload || {}) };
    const normalizedType = normalizeBorrowedTaskType(request.requested_task_type, borrowedPayload);
    let routedRequest = normalizedType === request.requested_task_type
      ? request
      : { ...request, requested_task_type: normalizedType };
    let decision = routeWork(routedRequest, facts, options);
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`work-route:${request.source}:${request.source_id}:${decision.router_version}`],
    );
    const existing = await client.query(
      `SELECT r.id AS routing_receipt_id, r.task_id,
              to_jsonb(r) AS persisted_receipt, t.*,
              EXISTS (
                SELECT 1
                  FROM initiative_runs historical_run
                 WHERE historical_run.current_task_id = r.task_id
                   AND historical_run.orchestrator_version = 'v2'
              ) AS has_v2_run
         FROM work_routing_receipts r
         JOIN tasks t ON t.id = r.task_id
        WHERE r.source=$1 AND r.source_id=$2 AND r.router_version=$3
        ORDER BY r.anchor_generation DESC, r.created_at DESC
        LIMIT 1`,
      [request.source, request.source_id, decision.router_version],
    );
    const persistedReceipt = existing.rows[0]?.persisted_receipt;
    if (investigation) {
      decision.evidence = { ...decision.evidence, coding_investigation: persistedReceipt?.evidence?.coding_investigation ?? investigation };
    }
    const toonflowBootstrap = hasToonflowBootstrapScope(decision.map_scope);
    const toonflowCoding = decision.repo === TOONFLOW.registry && decision.pipeline === 'agent_development'
      && hasToonflowCodingScope(decision.map_scope);
    if (toonflowBootstrap) {
      const baseSha = await resolveToonflowBootstrapBase(routedRequest, decision, persistedReceipt);
      routedRequest = { ...routedRequest, base_sha: baseSha };
    } else if (toonflowCoding) {
      const suppliedRef = routedRequest.metadata?.base_ref;
      const persisted = persistedReceipt?.evidence;
      if ((suppliedRef != null && suppliedRef !== TOONFLOW.baseRef)
        || (persisted && persisted.base_ref !== TOONFLOW.baseRef)) {
        throw Object.assign(new Error('routing_evidence_invalid'), { code: 'routing_evidence_invalid' });
      }
      let baseSha = persisted?.base_sha;
      if (!persisted) {
        try {
          baseSha = await readToonflowMaster();
        } catch (error) {
          if (!(error instanceof ToonflowBootstrapMasterError)) throw error;
          throw new ToonflowBootstrapMasterError('toonflow_coding_master_unavailable', 503);
        }
      }
      if (routedRequest.base_sha != null && routedRequest.base_sha !== baseSha) {
        throw new ToonflowBootstrapMasterError('toonflow_coding_master_stale', 409);
      }
      routedRequest = { ...routedRequest, base_sha: baseSha };
    }
    if (
      decision.work_kind === 'coding_mutation'
      && (!decision.evidence.branch || !decision.evidence.base_sha)
    ) {
      const persistedEvidence = persistedReceipt?.evidence;
      const evidence = persistedEvidence
        ? {
            branch: routedRequest.branch ?? persistedEvidence.branch,
            base_sha: routedRequest.base_sha ?? persistedEvidence.base_sha,
          }
        : await (options.resolveRoutingEvidence ?? resolveCanonicalRoutingEvidence)(
          { ...routedRequest, repo: decision.repo },
          facts,
        );
      routedRequest = { ...routedRequest, ...evidence };
      decision = routeWork(routedRequest, facts, options);
    }
    if (
      decision.work_kind === 'coding_mutation'
      && (
        !isCanonicalTaskBranch(decision.evidence.branch)
        || !GIT_SHA_PATTERN.test(decision.evidence.base_sha ?? '')
      )
    ) {
      const error = new Error('routing_evidence_invalid');
      error.code = 'routing_evidence_invalid';
      throw error;
    }
    if (decision.repo && isCanvasRepository(request.repo_hint) && !isCanvasRepository(decision.repo)) {
      throw Object.assign(new Error('routing_map_scope_unresolved'), { code: 'routing_map_scope_unresolved' });
    }
    const canvasRepo = isCanvasRepository(decision.repo) && !toonflowBootstrap && !toonflowCoding;
    if (toonflowBootstrap) {
      decision = toonflowBootstrapRoutingEvidence(routedRequest, decision);
    } else if (toonflowCoding) {
      const identity = { ...decision.evidence, repo: decision.repo, base_repo: TOONFLOW.repo,
        base_ref: TOONFLOW.baseRef, map_scope: decision.map_scope };
      if (!matchesToonflowCodingPayload(identity)) {
        throw Object.assign(new Error('routing_evidence_invalid'), { code: 'routing_evidence_invalid' });
      }
      decision = { ...decision, evidence: { ...decision.evidence, base_ref: TOONFLOW.baseRef } };
    } else if (canvasRepo) {
      decision = { ...decision, evidence: await canvasRoutingEvidence(client, decision) };
    }
    if (continuation) {
      if (persistedReceipt && persistedReceipt.evidence?.coding_investigation_task_id !== request.parent_task_id) {
        throw new Error('invalid_coding_investigation_source');
      }
      if (!persistedReceipt) await assertInvestigationMapOwnership(client, decision, continuation);
      decision.evidence = { ...decision.evidence, coding_investigation_task_id: request.parent_task_id };
    }
    const task = request.task ?? {};
    // kind 真列（迁移 466，决策 df67a9d6）：调用方给了就校验后照写（Jev/人工判定优先），
    // 没给按 canonical_task_type 从注册表派生。非法值在这里抛 → 走下面的 ROLLBACK，不 INSERT。
    const taskKind = task.kind != null ? assertTaskKind(task.kind) : deriveTaskKind(decision.canonical_task_type);
    // 接力棒脊柱：parent_task_id 走真列（458）。合法 uuid + 父存在 + 不指向自己，否则 400 级错误。
    const parentTaskId = await resolveParentTaskId(client, task.parent_task_id ?? request.parent_task_id ?? null);
    // sequence_no 缺省 = 父下 max+1；无父不查（不给无链任务加查询）
    let sequenceNo = task.sequence_no ?? null;
    if (parentTaskId && sequenceNo == null) {
      const seq = await client.query(
        'SELECT COALESCE(MAX(sequence_no), 0) + 1 AS n FROM tasks WHERE parent_task_id = $1::uuid',
        [parentTaskId],
      );
      sequenceNo = Number(seq.rows[0]?.n ?? 1);
    }
    const directContractSeed = normalizeDirectContractSeed(routedRequest, decision);
    const payload = {
      ...(request.metadata || {}),
      ...(task.payload || {}),
      ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
      work_kind: decision.work_kind,
      change_kind: decision.change_kind,
      requested_task_type: request.requested_task_type ?? task.task_type ?? null,
      default_execution_profile: decision.default_execution_profile,
      execution_profile_override: decision.execution_profile_override ?? null,
      repo: decision.repo,
      map_scope: decision.map_scope,
      impact_contract_required: decision.impact_contract_required,
      ...(decision.evidence.branch ? { branch: decision.evidence.branch } : {}),
      ...(decision.evidence.base_sha ? { base_sha: decision.evidence.base_sha } : {}),
      ...(toonflowCoding ? { base_ref: TOONFLOW.baseRef } : {}),
      ...(decision.pipeline === 'headed_development' ? {headed_manual:'true',orchestrator:'headed-session'} : {}),
      ...(decision.pipeline === 'agent_development' ? { orchestrator: 'codex-bridge',
        base_repo: decision.repo.includes('/') ? decision.repo : `perfectuser21/${decision.repo}` } : {}),
    };
    // 调用方沿用旧 kernel 元数据（如 GP 签字 metadata）时不把 kernel-v1 标记带进现役开发单
    delete payload.harness_runtime;
    delete payload.harness_mode;
    if (existing.rows[0]) {
      const persisted = existing.rows[0].persisted_receipt;
      const persistedDirectSeed = persisted.direct_contract_seed ?? null;
      const legacyDirectSeed = directContractSeed != null && persistedDirectSeed == null;
      const sameRoute = persisted.work_kind === decision.work_kind
        && persisted.change_kind === decision.change_kind
        && persisted.pipeline === decision.pipeline
        && (persisted.canonical_task_type === decision.canonical_task_type
          // 归一前已按借壳老类型入账的同一来源（重放/重试）仍算同一路由，返回已有单，不报幂等冲突
          || (normalizedType !== request.requested_task_type
            && persisted.canonical_task_type === request.requested_task_type)
        )
        && persisted.default_execution_profile === decision.default_execution_profile
        && (persisted.execution_profile_override ?? null)
          === (decision.execution_profile_override ?? null)
        && persisted.repo === decision.repo
        && JSON.stringify(persisted.map_scope) === JSON.stringify(decision.map_scope)
        && persisted.impact_contract_required === decision.impact_contract_required
        && persisted.orchestrator === decision.orchestrator
        && JSON.stringify(canonicalJson(stripReanchorEvidence(persisted.evidence)))
          === JSON.stringify(canonicalJson(stripReanchorEvidence(decision.evidence)))
        && (
          legacyDirectSeed
          || JSON.stringify(canonicalJson(persistedDirectSeed))
            === JSON.stringify(canonicalJson(directContractSeed))
        );
      if (!sameRoute) {
        const conflict = new Error('work_route_idempotency_conflict');
        conflict.code = 'work_route_idempotency_conflict';
        throw conflict;
      }
      // 只读任务没有地图写入锚；仅编码重放需要该权威校验。
      if (persisted.work_kind === 'coding_mutation') assertRouteSnapshotLaunchAuthority({
        taskStatus: existing.rows[0].status,
        validationVersion: legacyDirectSeed
          ? null
          : persisted.map_scope_validation_version,
        hasV2Run: existing.rows[0].has_v2_run,
      });
      const persistedDecision = {
        work_kind: persisted.work_kind,
        change_kind: persisted.change_kind,
        pipeline: persisted.pipeline,
        canonical_task_type: persisted.canonical_task_type,
        default_execution_profile: persisted.default_execution_profile,
        execution_profile_override: persisted.execution_profile_override ?? null,
        repo: persisted.repo,
        map_scope: persisted.map_scope,
        impact_contract_required: persisted.impact_contract_required,
        orchestrator: persisted.orchestrator,
        router_version: persisted.router_version,
        route_reason: persisted.route_reason,
        evidence: persisted.evidence,
        direct_contract_seed: persisted.direct_contract_seed ?? null,
        decided_at: persisted.created_at,
      };
      if (canvasRepo) await assertCanvasRoutingSourceCurrent(client, decision.evidence);
      if (ownsTransaction) await client.query('COMMIT');
      return {
        task_id: existing.rows[0].task_id,
        routing_receipt_id: existing.rows[0].routing_receipt_id,
        task: existing.rows[0],
        decision: persistedDecision,
        deduplicated: true,
      };
    }
    await assertMutationMapScopeResolvable(client, decision);
    // 决策分档机械守卫（决策 105a5868，链 bf5088a3 棒5）：幂等命中之后、物化 task 之前。
    // ① goal_id 给了必须是 KR 级（Objective id 会被 tick 派发白名单静默过滤）
    // ② blocked_reason=owner_decision 必须带协议（缺项抛，事务 ROLLBACK，不留半截任务）
    await assertGoalIsKeyResult(client, task.goal_id ?? null);
    assertOwnerDecisionProtocol({ reason: task.blocked_reason ?? null, detail: task.blocked_detail ?? null });
    // executor=script 一等类型（棒 3）：script_run 的 payload 契约（host 只认跑场机 / cmd 无控制字符 / env 白名单 / timeout 必填）
    // 在物化 task 前必过，违规抛 script_payload_invalid，事务 ROLLBACK，不留半截任务。
    assertScriptPayloadForType(decision.canonical_task_type, payload);
    // 派发只认路由表（任务 0a70684f）：要以 queued 进队却解析不到执行者的单建单即拒（code=no_executor_for_task_type），
    // 事务 ROLLBACK，不再进队后被 tick 反复 claim→退役通道→回 queued 静默卡死。动态配置（task_type_configs）同 executor 口径优先。
    assertTaskTypeHasExecutor(
      { task_type: decision.canonical_task_type, status: task.status ?? 'queued', payload },
      { dynamic: getCachedConfig(decision.canonical_task_type) },
    );
    const taskResult = await client.query(
      `INSERT INTO tasks (
         title, description, priority, task_type, status,
         project_id, area_id, goal_id, location, payload, trigger_source,
         domain, okr_initiative_id, ability_id, blocked_at,
         tags, prd_content, execution_profile, owner_role, delivery_type,
         created_by, dept, phase, executor_kind,
         parent_task_id, sequence_no, kind, blocked_reason, blocked_detail
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20,$21,$22,$23,$24,
         $25::uuid, $26::int, $27, $28, $29::jsonb
       ) RETURNING *`,
      [
        request.title,
        request.description || null,
        task.priority ?? 'P2',
        decision.canonical_task_type,
        task.status ?? 'queued',
        task.project_id ?? null,
        task.area_id ?? null,
        task.goal_id ?? null,
        task.location ?? 'us',
        JSON.stringify(payload),
        task.trigger_source ?? request.source,
        task.domain ?? request.declared_domain ?? null,
        task.okr_initiative_id ?? null,
        task.ability_id ?? null,
        task.blocked_at ?? null,
        task.tags ?? [],
        task.prd_content ?? null,
        task.execution_profile ?? null,
        task.owner_role ?? null,
        task.delivery_type ?? 'code-only',
        task.created_by ?? null,
        task.dept ?? null,
        task.phase ?? 'dev',
        task.executor_kind ?? null,
        parentTaskId,
        sequenceNo,
        taskKind,
        task.blocked_reason ?? null,
        task.blocked_detail == null ? null : JSON.stringify(task.blocked_detail),
      ],
    );
    const taskId = taskResult.rows[0].id;
    const receiptResult = await client.query(
      `INSERT INTO work_routing_receipts (task_id,source,source_id,work_kind,change_kind,pipeline,canonical_task_type,default_execution_profile,execution_profile_override,repo,map_scope,impact_contract_required,orchestrator,router_version,route_reason,evidence,map_scope_validation_version,direct_contract_seed,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [taskId, request.source, request.source_id, decision.work_kind, decision.change_kind, decision.pipeline, decision.canonical_task_type, decision.default_execution_profile, decision.execution_profile_override ?? null, decision.repo, JSON.stringify(decision.map_scope), decision.impact_contract_required, decision.orchestrator, decision.router_version, decision.route_reason, JSON.stringify(decision.evidence), decision.work_kind === 'coding_mutation' ? MAP_SCOPE_VALIDATION_VERSION : null, directContractSeed == null ? null : JSON.stringify(directContractSeed), decision.decided_at],
    );
    const receiptId = receiptResult.rows[0].id;
    await client.query('UPDATE tasks SET payload = payload || $2::jsonb WHERE id=$1', [taskId, JSON.stringify({ routing_receipt_id: receiptId })]);
    await client.query(
      `INSERT INTO cecelia_events (event_type,source,payload)
       VALUES ($1,'work-router',$2::jsonb)`,
      ['work_routed', JSON.stringify({
        task_id: taskId,
        routing_receipt_id: receiptId,
        source: request.source,
        work_kind: decision.work_kind,
        change_kind: decision.change_kind,
        pipeline: decision.pipeline,
        repo: decision.repo,
        route_reason: decision.route_reason,
      })],
    );
    // owner_decision：waiting_on=human 才进主理人待办（同事务，任务与待办同生共死）
    if (task.blocked_reason === OWNER_DECISION_REASON) {
      await openOwnerDecisionPendingAction(client, { taskId, title: request.title, detail: task.blocked_detail });
    }
    // 依赖单一写口：建单带 payload.depends_on → 同事务写 hard 边（宽松：脏 id 跳过，不因历史调用方让建单失败）
    if (Array.isArray(payload.depends_on) && payload.depends_on.length > 0) {
      await addTaskDependencies(client, taskId, payload.depends_on, { strict: false });
    }
    if (canvasRepo) await assertCanvasRoutingSourceCurrent(client, decision.evidence);
    if (ownsTransaction) await client.query('COMMIT');
    return {
      task_id: taskId,
      routing_receipt_id: receiptId,
      task: {
        ...taskResult.rows[0],
        payload: { ...payload, routing_receipt_id: receiptId },
      },
      decision,
    };
  } catch (error) {
    if (ownsTransaction) await client.query('ROLLBACK');
    if (ownsTransaction) {
      try {
        await client.query(
          `INSERT INTO cecelia_events (event_type,source,payload)
           VALUES ($1,'work-router',$2::jsonb)`,
          ['work_route_blocked', JSON.stringify({
            source: request?.source ?? null,
            source_id: request?.source_id ?? null,
            reason_code: error?.code ?? error?.message ?? 'work_route_blocked',
          })],
        );
      } catch { /* 路由原错误保持权威，事件写入不得覆盖它。 */ }
    }
    throw error;
  } finally {
    if (ownsTransaction && typeof client.release === 'function') client.release();
  }
}
