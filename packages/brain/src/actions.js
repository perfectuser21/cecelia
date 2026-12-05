import { assertCanvasClaim, assertManagedToonflowRoute } from './lib/canvas-batch-source.js';
import {withNativeAgentMutationGuard,assertNoNativeAgentOwner} from './lib/native-agent-task-control.js';
import {transaction} from './execution-directory/store.js';
import {assertActiveDevelopmentTask} from './lib/task-type-registry.js';
import { COMPANY_KR_SQL_GUARD, isCompanyKr } from './lib/company-kr-metrics.js';
import { randomUUID } from 'node:crypto';
import pool from './db.js';
import { broadcastTaskState } from './task-updater.js';
import { afterTerminalTransition, isTerminalStatus } from './lib/task-terminal.js';
import { codingPathwayTerminalGateSql } from './lib/coding-pathway-completion.js';
import { RELAY_TERMINAL_STATUSES } from './lib/task-status-transitions.js';
import { assertAuthoringCompletion } from './workflow-authoring/task-guard.js';
import { detectDomain } from './domain-detector.js';
import { getDomainRole } from './role-registry.js';
import { createRoutedTask } from './work-routing-store.js';
import {
  RESEARCH_TASK_TYPES as _R, REVIEW_TASK_TYPES as _V, CODING_TASK_TYPES as _K,
  NO_GOAL_TASK_TYPES, LAYER_RETIRED_TASK_TYPES,
} from './lib/task-type-registry.js';

/**
 * Check if a task type is a system/internal task that doesn't require goal_id
 * @param {string} task_type - Task type
 * @param {string} trigger_source - Trigger source
 * @returns {boolean} - True if system task
 */
function isSystemTask(task_type, trigger_source) {
  // System task types that don't need goal association — 名单见 lib/task-type-registry.js（NO_GOAL_TASK_TYPES）。

  // System trigger sources that don't need goal association
  const systemSources = ['manual', 'test', 'watchdog', 'circuit_breaker', 'cortex', 'self_drive', 'auto_fix', 'execution_callback_harness', 'harness_watcher'];

  return NO_GOAL_TASK_TYPES.includes(task_type) || systemSources.includes(trigger_source);
}

// 名单见 lib/task-type-registry.js（RESEARCH_TASK_TYPES / REVIEW_TASK_TYPES / CODING_TASK_TYPES）。
const RESEARCH_TASK_TYPES = new Set(_R);
const REVIEW_TASK_TYPES = new Set(_V);
const CODING_TASK_TYPES = new Set(_K);

function routeSource(triggerSource, explicitSource) {
  if (explicitSource) return explicitSource;
  if (['manual', 'chat', 'chat_thalamus', 'user_headed'].includes(triggerSource)) return 'conversation';
  if (triggerSource?.includes('scheduler')) return 'scheduler';
  if (['proposal', 'child', 'execution_callback_harness'].includes(triggerSource)) return 'child';
  return 'discovery';
}

function legacyWorkContract({ taskType, mutationIntent, workDomain }) {
  if (mutationIntent) return { mutation_intent: mutationIntent, declared_domain: workDomain };
  if (CODING_TASK_TYPES.has(taskType)) return { mutation_intent: 'write', declared_domain: 'coding' };
  if (RESEARCH_TASK_TYPES.has(taskType)) return { mutation_intent: 'none', declared_domain: 'research' };
  if (REVIEW_TASK_TYPES.has(taskType)) return { mutation_intent: 'read_only', declared_domain: 'coding' };
  return { mutation_intent: 'none', declared_domain: 'operations' };
}

/**
 * Create a new task
 * @param {Object} params
 * @param {string} params.title - Task title
 * @param {string} params.description - Task description
 * @param {string} params.priority - P0/P1/P2
 * @param {string} params.project_id - Feature ID (not Project!)
 * @param {string} params.goal_id - KR ID (required for most tasks)
 * @param {string[]} params.tags - Tags
 * @param {string} params.task_type - dev/talk/review
 * @param {string} params.context - Legacy description field
 * @param {string} params.prd_content - PRD content (秋米写的)
 * @param {string} params.execution_profile - US_CLAUDE_OPUS/US_CLAUDE_SONNET/etc
 * @param {Object} params.payload - Additional payload (initiative_id, kr_goal)
 * @param {string} params.domain - Business domain (coding/quality/agent_ops/...)
 * @param {string} params.owner_role - Role owning this task (auto-inferred from domain if omitted)
 * @param {string} [params.dedupe_key] - DB 级幂等键，≤255 字符；超长调用方自行 hash（超长会抛错）
 * @param {number} [params.dedupe_ttl_sec] - dedupe_key 的存活时长（秒），默认 3600
 */
async function createTask({ title, description, priority, project_id, area_id, goal_id, okr_initiative_id, ability_id, blocked_at, tags, task_type, status, location, context, prd_content, execution_profile, payload, trigger_source, domain: domainInput, owner_role: ownerRoleInput, delivery_type, created_by, dept, phase, executor_kind, journey_id, dedupe_key, dedupe_ttl_sec, source, source_id, mutation_intent, declared_domain, declared_change_kind, execution_profile_override_request, repo_hint, map_scope_hint, branch, base_sha, parent_task_id, sequence_no = null, allow_unscoped = false, db = pool }, internal = {}) {
  const requestedTaskType = task_type || 'dev';
  assertActiveDevelopmentTask({task_type:requestedTaskType,payload});

  // scope/initiative 层退役（决策 ee4842a6/3feeae3e，接力棒链 2afa6d69 棒4）：这几个
  // headless 拆解 task_type 的目标层已冻结，建单在这里统一拒绝，不让请求打到
  // 一个必然失败的下游（registry 行本身保留，见 lib/task-type-registry.js）。
  if (LAYER_RETIRED_TASK_TYPES.includes(requestedTaskType)) {
    const error = `layer_retired: task_type="${requestedTaskType}" 所属层已退役（决策 ee4842a6），不再接受建单`;
    console.error(`[Action] ${error}`);
    return { success: false, error: 'layer_retired', decision: 'ee4842a6', message: error };
  }

  // Validate goal_id (required for most tasks except system tasks)
  if (!goal_id && !allow_unscoped && !isSystemTask(requestedTaskType, trigger_source)) {
    const error = `goal_id is required for task_type="${requestedTaskType}" trigger_source="${trigger_source}"`;
    console.error(`[Action] Validation failed: ${error}`);
    throw new Error(error);
  }

  // Dedup: skip if queued/in_progress, or completed within 24 h
  // For system-generated tasks (rumination/cortex/auto_fix), also skip failed within 72 h
  // to prevent self-reinforcing loops where a failed task triggers its own re-creation
  if (!source || !source_id) {
    const SYSTEM_TRIGGER_SOURCES = ['rumination', 'cortex', 'auto_fix'];
    const isSystemTrigger = SYSTEM_TRIGGER_SOURCES.includes(trigger_source);
    const dedupResult = await db.query(`
      SELECT * FROM tasks
      WHERE title = $1
        AND (goal_id IS NOT DISTINCT FROM $2)
        AND (project_id IS NOT DISTINCT FROM $3)
        AND (
          status IN ('queued', 'in_progress')
          OR (status = 'completed' AND completed_at > NOW() - INTERVAL '24 hours')
          OR ($4 AND status = 'failed' AND updated_at > NOW() - INTERVAL '72 hours')
        )
      LIMIT 1
    `, [title, goal_id || null, project_id || null, isSystemTrigger]);

    if (dedupResult.rows.length > 0) {
      const existing = dedupResult.rows[0];
      console.log(`[Action] Dedup: task "${title}" already exists (id: ${existing.id}, status: ${existing.status})`);
      return { success: true, task: existing, deduplicated: true };
    }
  }

  // 协议卫生包：DB 级 dedupe_key 幂等（可选，跨 Brain 重启持久）
  let _dedupeClaimed = false;
  if (dedupe_key) {
    const { claimDedupeKey } = await import('./lib/dedupe.js');
    const claim = await claimDedupeKey('create_task', dedupe_key, dedupe_ttl_sec || 3600, db);
    if (!claim.claimed) {
      console.log(`[Action] Dedup (dedupe_key): task "${title}" skipped (key=${dedupe_key})`);
      return { success: true, deduplicated: true, dedupe_key_hit: true };
    }
    _dedupeClaimed = !claim.degraded;
  }

  try {
    const effectivePayload = journey_id ? { ...(payload ?? {}), journey_id } : payload;
    const detected = detectDomain(`${title} ${description || context || ''}`);
    const taskDomain = domainInput ?? (detected.confidence > 0 ? detected.domain : null);
    const ownerRole = ownerRoleInput ?? (taskDomain ? getDomainRole(taskDomain) : null);
    const workContract = legacyWorkContract({
      taskType: requestedTaskType,
      mutationIntent: mutation_intent,
      workDomain: declared_domain,
    });
    const routed = await createRoutedTask(db, {
      source: routeSource(trigger_source, source),
      source_id: source_id ?? dedupe_key ?? randomUUID(),
      title,
      description: description || context || '',
      requested_task_type: requestedTaskType,
      declared_change_kind,
      execution_profile_override_request,
      declared_domain: workContract.declared_domain,
      mutation_intent: workContract.mutation_intent,
      repo_hint,
      map_scope_hint,
      parent_task_id,
      branch,
      base_sha,
      metadata: effectivePayload ?? {},
      task: {
        priority: priority || 'P1',
        project_id: project_id || null,
        area_id: area_id || null,
        goal_id: goal_id || null,
        okr_initiative_id: okr_initiative_id || null,
        ability_id: ability_id || null,
        blocked_at: blocked_at || null,
        status: status || 'queued',
        location: location || 'us',
        tags: tags || [],
        prd_content: prd_content || null,
        execution_profile: execution_profile || null,
        trigger_source: trigger_source || 'brain_auto',
        domain: taskDomain,
        owner_role: ownerRole,
        delivery_type: delivery_type || 'code-only',
        created_by: created_by || null,
        dept: dept || null,
        phase: phase || 'dev',
        executor_kind: executor_kind || null,
        parent_task_id: parent_task_id || null,
        sequence_no: sequence_no ?? null,
      },
    }, null, typeof db.connect === 'function' && db.constructor?.name !== 'Client'
      ? { imageRetentionAuthority: internal.imageRetentionAuthority, appServerAuthority: internal.appServerAuthority, linuxPoolAuthority: internal.linuxPoolAuthority }
      : { transaction: 'existing', imageRetentionAuthority: internal.imageRetentionAuthority, appServerAuthority: internal.appServerAuthority, linuxPoolAuthority: internal.linuxPoolAuthority });

    const task = routed.task;
    console.log(`[Action] Created task: ${task.id} - ${title} (type: ${task.task_type})`);

    // Broadcast task creation to WebSocket clients
    if (db === pool) await broadcastTaskState(task.id);

    return { success: true, task };
  } catch (err) {
    if (_dedupeClaimed) {
      const { releaseDedupeKey } = await import('./lib/dedupe.js');
      await releaseDedupeKey('create_task', dedupe_key, db);
    }
    throw err;
  }
}

/**
 * 已退役（决策 ee4842a6/3feeae3e，接力棒链 2afa6d69 棒4）：Initiative 层随
 * okr_initiatives 一起冻结，不再写入任何表。GTD 模型下"1-2 小时功能模块"直接
 * 建 tasks 行挂 project_id，不再经过 Initiative 这层。
 * 保留函数签名与调用方（routes/actions.js /action/create-initiative）兼容，
 * 恒返回 layer_retired，不查询数据库。
 * @param {Object} params
 * @param {string} params.name
 * @param {string} params.parent_id
 * @returns {Promise<{ success: false, error: string, decision: string, message: string }>}
 */
async function createInitiative({ name, parent_id } = {}) {
  if (!name || !parent_id) {
    return { success: false, error: 'name and parent_id are required' };
  }
  return {
    success: false,
    error: 'layer_retired',
    decision: 'ee4842a6',
    message: 'Initiative 层已退役，GTD 模型下请直接创建 task 并挂 project_id',
  };
}

/**
 * 已退役（决策 ee4842a6/3feeae3e，接力棒链 2afa6d69 棒4）：Scope 层随
 * okr_scopes 一起冻结，不再写入任何表。
 * 保留函数签名与调用方（routes/actions.js /action/create-scope）兼容，
 * 恒返回 layer_retired，不查询数据库。
 * @param {Object} params
 * @param {string} params.name
 * @param {string} params.parent_id
 * @returns {Promise<{ success: false, error: string, decision: string, message: string }>}
 */
async function createScope({ name, parent_id } = {}) {
  if (!name || !parent_id) {
    return { success: false, error: 'name and parent_id are required' };
  }
  return {
    success: false,
    error: 'layer_retired',
    decision: 'ee4842a6',
    message: 'Scope 层已退役，GTD 模型下请直接创建 task 并挂 project_id',
  };
}

/**
 * Create a new Project (写入 projects 表, type='project')
 * Project = 1-2 周的项目，可以跨多个 Repository
 * @param {Object} params
 * @param {string} params.name - Project name
 * @param {string} params.description - Project description
 * @param {string} params.repo_path - Primary repository path (optional, use project_repos for multi-repo)
 * @param {string[]} params.repo_paths - Multiple repository paths
 * @param {string[]} params.kr_ids - Associated KR IDs
 */
async function createProject({ name, description, repo_path, repo_paths, kr_ids, domain: domainInput, owner_role: ownerRoleInput }) {
  if (!name) {
    return { success: false, error: 'name is required' };
  }

  // 未提供 domain/owner_role 时自动检测
  const detected = detectDomain(`${name} ${description || ''}`);
  const domain = domainInput ?? detected.domain;
  const owner_role = ownerRoleInput ?? detected.owner_role;

  // 棒4（决策 ee4842a6/3feeae3e）：Project 创建真身表已改指 projects（与棒1
  // /api/brain/projects、/api/brain/okr/projects 同一张表）；okr_projects 停写
  // （migration 499 写保护），repo_path 落真身表自己的列，不再塞进 metadata。
  const primaryRepo = repo_path || (repo_paths?.[0]) || null;
  const result = await pool.query(`
    INSERT INTO projects (name, description, status, owner_role, repo_path, metadata)
    VALUES ($1, $2, 'active', $3, $4, $5)
    RETURNING *
  `, [
    name,
    description || '',
    owner_role,
    primaryRepo,
    JSON.stringify({ domain }),
  ]);

  const projectRow = result.rows[0];
  const project = { ...projectRow, repo_path: projectRow.repo_path || null };

  // Link to first KR if provided
  if (Array.isArray(kr_ids) && kr_ids.length > 0) {
    await pool.query(
      'UPDATE projects SET kr_id = $1 WHERE id = $2',
      [kr_ids[0], project.id]
    );
    project.kr_id = kr_ids[0];
  }

  console.log(`[Action] Created project: ${project.id} - ${name}`);
  return { success: true, project };
}

function toonflowClaimPredicate(start) {
  return `claimed_by = $${start} AND claimed_at = $${start + 1}::timestamptz
    AND payload->>'routing_receipt_id' = $${start + 2} AND payload->>'base_sha' = $${start + 3}`;
}

/**
 * Update task status/priority
 */
async function updateTask({ task_id, status, priority }, { toonflowDispatchClaim } = {}) {
  let claimBinding = [];
  if (toonflowDispatchClaim !== undefined) {
    const { claimer, claimStamp, receiptId, baseSha } = toonflowDispatchClaim ?? {};
    if (status !== 'in_progress' || priority !== undefined || typeof claimer !== 'string' || !claimer.trim()
      || typeof claimStamp !== 'string' || !Number.isFinite(Date.parse(claimStamp))
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receiptId ?? '')
      || !/^[a-f0-9]{40}$/.test(baseSha ?? '')) return { success: false, error: 'Toonflow dispatch claim invalid' };
    claimBinding = [claimer, claimStamp, receiptId, baseSha];
  }
  await assertAuthoringCompletion(pool, status, 'id = $1', [task_id]);
  const updates = [];
  const values = [];
  let idx = 1;

  if (status) {
    updates.push(`status = $${idx++}`);
    values.push(status);

    // Update timestamps based on status
    if (status === 'in_progress') {
      updates.push(`started_at = NOW()`);
    } else if (status === 'completed') {
      updates.push(`completed_at = NOW()`);
    } else if (status === 'queued') {
      // Clear claim so the task can be re-selected by selectNextDispatchableTask
      updates.push(`claimed_by = NULL`);
      updates.push(`claimed_at = NULL`);
    }
  }
  if (priority) {
    updates.push(`priority = $${idx++}`);
    values.push(priority);
  }

  if (updates.length === 0) {
    return { success: false, error: 'No updates provided' };
  }

  values.push(task_id);
  // Atomic guards:
  // - in_progress: only from queued (prevents double-dispatch race)
  // - queued: never from terminal states (completed/cancelled) — monitor/retry
  //   callers must not resurrect finished tasks (issue 219a9efc oscillation);
  //   explicit manual psql bypasses this by design
  let whereClause = `id = $${idx}`;
  if (status === 'in_progress') {
    whereClause += ` AND status = 'queued'`;
    if (claimBinding.length) {
      whereClause += ` AND ${toonflowClaimPredicate(values.length + 1)}`;
      values.push(...claimBinding);
    }
  } else if (status === 'queued') {
    whereClause += ` AND status NOT IN ('completed', 'cancelled')`;
  } else if (RELAY_TERMINAL_STATUSES.includes(status)) {
    whereClause += ` AND ${codingPathwayTerminalGateSql('$1')}`;
  }
  const write=async db=>{
    if (claimBinding.length) {
      // Only the scheduler's internal options can authorize this transition. The outer guard owns the row lock.
      const { rows: [task] } = await db.query(
        `SELECT id, task_type, payload, executor_kind FROM tasks
          WHERE id=$1 AND status='queued' AND ${toonflowClaimPredicate(2)}`, [task_id, ...claimBinding],
      );
      if (!task || (task.executor_kind != null && task.executor_kind !== 'external-worker')
        || task.payload?.work_kind !== 'coding_mutation'
        || [true, 'true'].includes(task.payload.headed_manual) || [true, 'true'].includes(task.payload.parallel_worker)
        || ['common_runner', 'headed_takeover', 'commander_protocol'].some(key => Object.hasOwn(task.payload, key))) {
        return { rows: [] };
      }
      await assertManagedToonflowRoute(db, task);
    } else if (status === 'in_progress') {
      const { rows: [task] } = await db.query('SELECT id, payload FROM tasks WHERE id=$1', [task_id]);
      await assertCanvasClaim(db, task, 'action');
    }
    return db.query(`
      UPDATE tasks SET ${updates.join(', ')}
      WHERE ${whereClause}
      RETURNING *
    `, values);
  };
  const result = status?await withNativeAgentMutationGuard(pool,task_id,write):await write(pool);

  if (result.rows.length === 0) {
    const error = status === 'in_progress'
      ? 'Task not found or already dispatched'
      : (status === 'queued'
          ? 'Task not found or in terminal state (completed/cancelled cannot be requeued)'
          : 'Task not found');
    return { success: false, error };
  }

  const task = result.rows[0];
  console.log(`[Action] Updated task: ${task_id}`);

  // 终态收口（lib/task-terminal.js）：update_task 动作写成终态后必经钩子（completed / completed_no_pr 接棒）
  if (status && isTerminalStatus(status)) {
    await afterTerminalTransition(pool, task_id, status);
  }

  // Broadcast task update to WebSocket clients
  await broadcastTaskState(task_id);

  return { success: true, task };
}

/**
 * Create a new goal
 * @param {string} params.domain - Business domain (coding/quality/agent_ops/...)
 * @param {string} params.owner_role - Role owning this goal (auto-inferred from domain if omitted)
 */
async function createGoal({ title, description, priority, project_id, target_date, parent_id, type, domain: domainInput, owner_role: ownerRoleInput }) {
  // Auto-determine type based on parent if not provided
  let goalType = type;
  if (!goalType && parent_id) {
    // 新 OKR 表：先查 key_results，再查 objectives，再查 visions（UUID 相同）
    const parentResult = await pool.query(`
      SELECT 'global_kr' AS type FROM key_results WHERE id = $1
      UNION ALL
      SELECT 'area_okr' AS type FROM objectives WHERE id = $1
      UNION ALL
      SELECT 'vision' AS type FROM visions WHERE id = $1
      LIMIT 1
    `, [parent_id]);
    if (parentResult.rows.length > 0) {
      const parentType = parentResult.rows[0].type;
      // Map parent type to child type
      if (parentType === 'mission') {
        goalType = 'global_kr';
      } else if (parentType === 'vision') {
        goalType = 'area_kr';
      } else if (parentType === 'global_kr') {
        goalType = 'area_okr';
      } else {
        goalType = 'area_okr'; // Default to area_okr for other cases
      }
    }
  } else if (!goalType) {
    // No parent and no type specified - assume it's a top-level mission
    goalType = 'mission';
  }

  // domain 明确传入时使用，否则从 title+description 自动检测
  let domain, owner_role;
  if (domainInput !== undefined) {
    domain = domainInput;
    owner_role = ownerRoleInput ?? getDomainRole(domain);
  } else {
    const detected = detectDomain(`${title} ${description || ''}`);
    if (detected.confidence > 0) {
      domain = detected.domain;
      owner_role = ownerRoleInput ?? detected.owner_role;
    } else {
      domain = null;
      owner_role = ownerRoleInput ?? null;
    }
  }

  let goalResult;
  const endDate = target_date || null;
  const metaJson = JSON.stringify({ type: goalType, project_id: project_id || null, domain });

  if (goalType === 'vision' || goalType === 'mission') {
    goalResult = await pool.query(`
      INSERT INTO visions (title, description, status, owner_role, end_date, metadata)
      VALUES ($1, $2, 'active', $3, $4, $5)
      RETURNING *, title AS name
    `, [title, description || '', owner_role, endDate, metaJson]);
  } else if (goalType === 'area_okr' || goalType === 'global_kr') {
    goalResult = await pool.query(`
      INSERT INTO objectives (title, description, priority, status, owner_role, vision_id, end_date, metadata)
      VALUES ($1, $2, $3, 'active', $4, $5, $6, $7)
      RETURNING *, title AS name
    `, [title, description || '', priority || 'P1', owner_role, parent_id || null, endDate, metaJson]);
  } else if (goalType === 'area_kr') {
    goalResult = await pool.query(`
      INSERT INTO key_results (title, description, priority, status, owner_role, objective_id, end_date, metadata)
      VALUES ($1, $2, $3, 'active', $4, $5, $6, $7)
      RETURNING *, title AS name
    `, [title, description || '', priority || 'P1', owner_role, parent_id || null, endDate, metaJson]);
  } else {
    throw new Error(`createGoal: unsupported goalType '${goalType}'`);
  }

  const goal = goalResult.rows[0];
  console.log(`[Action] Created goal: ${goal.id} - ${title} (type: ${goalType})`);
  return { success: true, goal };
}

/**
 * Update goal status/progress
 */
async function updateGoal({ goal_id, status, progress }) {
  const updates = [];
  const values = [];
  let idx = 1;

  if (status) {
    updates.push(`status = $${idx++}`);
    values.push(status);
  }
  if (progress !== undefined) {
    updates.push(`progress = $${idx++}`);
    values.push(progress);
  }

  if (updates.length === 0) {
    return { success: false, error: 'No updates provided' };
  }

  updates.push(`updated_at = NOW()`);

  // 1. Try objectives (status only — no progress column)
  const _statusUpdates = updates.filter(u => !u.startsWith('progress'));
  const _statusValues = values.filter((_, i) => {
    const uStr = updates[i];
    return !uStr || !uStr.startsWith('progress');
  });
  // Build status-only update for tables without progress
  const statusOnlyUpdates = [];
  const statusOnlyValues = [];
  let sIdx = 1;
  if (status) { statusOnlyUpdates.push(`status = $${sIdx++}`); statusOnlyValues.push(status); }
  statusOnlyUpdates.push(`updated_at = NOW()`);
  statusOnlyValues.push(goal_id);

  const objResult = await pool.query(
    `UPDATE objectives SET ${statusOnlyUpdates.join(', ')} WHERE id = $${sIdx} RETURNING *, title AS name`,
    statusOnlyValues
  );
  if (objResult.rows.length > 0) {
    console.log(`[Action] Updated goal (objectives): ${goal_id}`);
    return { success: true, goal: objResult.rows[0] };
  }

  // 2. Try key_results (has progress column)
  if (progress !== undefined) {
    const identity = await pool.query('SELECT metadata,custom_props FROM key_results WHERE id=$1', [goal_id]);
    if (isCompanyKr(identity.rows[0])) return { success: false, error: '公司KR progress须由原指标公式计算' };
  }
  const krUpdates = [];
  const krValues = [];
  let krIdx = 1;
  if (status) { krUpdates.push(`status = $${krIdx++}`); krValues.push(status); }
  if (progress !== undefined) { krUpdates.push(`progress = $${krIdx++}`); krValues.push(progress); }
  krUpdates.push(`updated_at = NOW()`);
  krValues.push(goal_id);
  const krResult = await pool.query(
    `UPDATE key_results SET ${krUpdates.join(', ')} WHERE id = $${krIdx} ${progress !== undefined ? `AND ${COMPANY_KR_SQL_GUARD}` : ''} RETURNING *, title AS name`,
    krValues
  );
  if (krResult.rows.length > 0) {
    console.log(`[Action] Updated goal (key_results): ${goal_id}`);
    return { success: true, goal: krResult.rows[0] };
  }

  // 3. Try visions (status only)
  const visResult = await pool.query(
    `UPDATE visions SET ${statusOnlyUpdates.join(', ')} WHERE id = $${sIdx} RETURNING *, title AS name`,
    statusOnlyValues
  );
  if (visResult.rows.length > 0) {
    console.log(`[Action] Updated goal (visions): ${goal_id}`);
    return { success: true, goal: visResult.rows[0] };
  }

  // 三新表均未找到，返回失败
  return { success: false, error: 'Goal not found' };
}

/**
 * Update working memory
 */
async function setMemory({ key, value }) {
  await pool.query(`
    INSERT INTO working_memory (key, value_json, updated_at)
    VALUES ($1, $2, NOW())
    ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
  `, [key, value]);

  console.log(`[Action] Set memory: ${key}`);
  return { success: true, key, value };
}

/**
 * Batch update tasks (pause all, resume all, etc.)
 */
async function batchUpdateTasks({ filter, update }) {
  let whereClause = '1=1';
  const values = [];
  let idx = 1;

  // Build filter
  if (filter.status) {
    whereClause += ` AND status = $${idx++}`;
    values.push(filter.status);
  }
  if (filter.priority) {
    whereClause += ` AND priority = $${idx++}`;
    values.push(filter.priority);
  }
  if (filter.project_id) {
    whereClause += ` AND project_id = $${idx++}`;
    values.push(filter.project_id);
  }

  await assertAuthoringCompletion(pool, update.status, whereClause, values);

  const filterValues=[...values];
  const completionGate = RELAY_TERMINAL_STATUSES.includes(update.status)
    ? ` AND ${codingPathwayTerminalGateSql(`$${idx}`)}` : '';

  // Build update
  const updates = [];
  if (update.status) {
    updates.push(`status = $${idx++}`);
    values.push(update.status);
  }
  if (update.priority) {
    updates.push(`priority = $${idx++}`);
    values.push(update.priority);
  }

  if (updates.length === 0) {
    return { success: false, error: 'No updates provided' };
  }

  const result = await transaction(pool,async db=>{
    const fields = update.status === 'in_progress' ? 'id, payload' : 'id';
    const locked=await db.query(`SELECT ${fields} FROM tasks WHERE ${whereClause} ORDER BY id FOR UPDATE`,filterValues);
    if(update.status)for(const row of locked.rows){
      await assertNoNativeAgentOwner(db,row.id);
      if (update.status === 'in_progress') await assertCanvasClaim(db, row, 'action');
    }
    await assertAuthoringCompletion(db,update.status,whereClause,filterValues);
    return db.query(`UPDATE tasks SET ${updates.join(', ')}
      WHERE ${whereClause} AND id=ANY($${values.length+1}::uuid[])${completionGate} RETURNING id`,[...values,locked.rows.map(row=>row.id)]);
  });

  // 终态收口（lib/task-terminal.js）：批量写成终态的每一行都必经钩子
  if (update.status && isTerminalStatus(update.status)) {
    for (const row of result.rows ?? []) {
      await afterTerminalTransition(pool, row.id, update.status);
    }
  }

  console.log(`[Action] Batch updated ${result.rowCount} tasks`);
  return { success: true, count: result.rowCount };
}

export {
  createTask,
  createInitiative,
  createScope,
  createProject,
  updateTask,
  createGoal,
  updateGoal,
  setMemory,
  batchUpdateTasks
};
