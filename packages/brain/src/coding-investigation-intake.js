import managedRepositories from '../scripts/fleet-worker/managed-coding-repositories.cjs';
import { createHash } from 'node:crypto';
import pool from './db.js';
import { HANDOFF_SCHEMA_VERSION } from './handoff.js';
import { codingInvestigationReceipt } from './lib/coding-investigation-relay.js';
import { capacityReason } from './lib/native-investigation-capacity.js';
import { TASK_STATUSES } from './lib/task-status-transitions.js';
import { readInvestigationSource } from './lib/coding-investigation-source.js';
import { createRoutedTask } from './work-routing-store.js';
import { investigationRevision, investigationSourcePrefix, trustedCodingInvestigation } from './lib/coding-investigation-contract.js';

const canonicalSlug = /^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i;

async function investigationProgress(task) {
  const { id, status, result } = task;
  const binding = result?.native_agent;
  const wait = binding?.capacity_wait?.receipt;
  if ((status === 'queued' && task.error_message === capacityReason)
      || (status === 'in_progress' && !binding?.receipt && wait?.status === 'waiting_resources'
        && wait.execution_state === 'not_started')) return { status: 'waiting_resources' };
  if (status === 'queued' || status === 'in_progress') return { status: 'investigating' };
  if (status !== 'completed') return { status };

  const receipt = await codingInvestigationReceipt(pool, task);
  if (receipt?.child_id) {
    const { rows } = await pool.query(
      `SELECT status FROM tasks WHERE id=$1 AND parent_task_id=$2 AND task_type='codex_dev'`, [receipt.child_id, id]);
    const childStatus = rows[0]?.status;
    if (TASK_STATUSES.includes(childStatus)) return { status: 'handed_off', childTaskId: receipt.child_id, childStatus };
  }
  const handoff = result?.handoff;
  if (handoff?.schema_version === HANDOFF_SCHEMA_VERSION && handoff.task_id === id
      && !handoff.synthesized && handoff.verdict === 'NEEDS_INPUT' && Array.isArray(handoff.not_done)) {
    const question = handoff.not_done[0];
    if (typeof question === 'string' && question.trim() && question.length <= 201)
      return { status: 'needs_input', question };
  }
  return result?.coding_investigation_delivery?.state === 'pending' ? { status, handoffPending: true } : { status };
}

// 调查只承接服务端验证的原始请求，不消费外部提供的地图、基线或重放命名空间。
export async function investigateCodingRequest(preview, options) {
  const { parsed, codingIntake, created } = preview;
  if (!parsed.codingRequest?.write || !codingIntake?.repo || options.createTasks === false
    || ['mapScope', 'repoHint', 'sourceIdPrefix', 'changeKind'].some(key => options[key] !== undefined)) return null;
  const { status, missingContext, originalInput, repo } = codingIntake;
  if (status !== 'ready' && (!missingContext.length || missingContext.some(field => !['change_target','map_scope'].includes(field)))) return null;

  const { rows } = await pool.query(
    `SELECT DISTINCT lower(adapter_config->>'source_repo') AS slug FROM map_scope_repositories
      WHERE repo=$1 OR (lower(adapter_config->>'source_repo')=lower($1)
        AND (repo=split_part($1,'/',2) OR repo=$1))`, [repo]);
  const slug = rows.length === 1 ? rows[0].slug : null;
  if (!canonicalSlug.test(slug ?? '') || !(repo === slug || repo === slug.split('/')[1])) return null;
  const projectId = created.project?.id ?? null;
  const goalId = options.goalId ?? null;
  const sourceId = investigationSourcePrefix + createHash('sha256').update(JSON.stringify([
    originalInput, slug, parsed.codingRequest.changeKind, options.projectId ?? null, goalId,
  ])).digest('hex');
  const prior = await pool.query(
    `SELECT t.id,t.status,t.task_type,t.error_message,t.result FROM work_routing_receipts r JOIN tasks t ON t.id=r.task_id
      WHERE r.source='conversation' AND r.source_id=$1 AND r.canonical_task_type='research'
        AND r.evidence->'coding_investigation'->>'original_input'=$2`, [sourceId, originalInput]);
  const result = (task, progress) => ({ ...preview, created: { ...created, tasks: [task] },
    codingIntake: { ...codingIntake, ...progress, investigationTaskId: task.id } });
  const replay = async task => result({ id: task.id, task_type: task.task_type, status: task.status },
    { replayed: true, ...await investigationProgress(task) });
  if (prior.rows.length) return replay(prior.rows[0]);
  if (status === 'ready') return null;

  const source = await readInvestigationSource(slug);
  if (!source) return preview;
  const managed = slug === managedRepositories.TOONFLOW.repo;
  const contract = { original_input: originalInput, repo, source_repo: slug, ...source,
    ...(managed && { requested_paths: parsed.codingRequest.requestedPaths ?? [],
      requested_paths_complete: parsed.codingRequest.requestedPathsComplete ?? (parsed.codingRequest.requestedPaths === undefined) }),
    change_kind: parsed.codingRequest.changeKind, source_revision: investigationRevision, project_id: projectId, goal_id: goalId };
  const { task, deduplicated } = await createRoutedTask(pool, {
    source: 'conversation', source_id: sourceId, title: '调查编码请求：' + originalInput.slice(0, 82),
    description: [
      '通过团队 /dev 固定读取器读取 Poteto Mode 与 investigation 原稿（' + investigationRevision + '），只读调查本次编码请求。',
      '用户原话：' + originalInput,
      ...(managed ? ['调查证据须覆盖用户点名的每个目标。map_scope_hint 填这些文件在活动地图中的功能节点。'] : []),
      '从 ' + slug + ' 的 ' + source.base_ref + ' 和提交 ' + source.base_sha + ' 复查行为、映射归属和需求。记录来源、意图及可证伪的验收条件。',
      '原请求、执行权和证据均充足时，把一个开发步骤交回原单。用 buildHandoff 或正式任务 PATCH 创建 result.handoff；'
        + 'schema_version=' + HANDOFF_SCHEMA_VERSION + '，task_id 为本调查 ID，verdict=PASS，done 为已证实的事实。'
        + 'next_steps 中唯一一步为 {kind:"dispatch_headless",title:"按调查结果继续",map_scope_hint:[本仓已发布的归属节点],'
        + 'coding_investigation:{intent,acceptance:[验收条件],evidence:[{path,blob_sha}]}}。将调查状态转为 completed 并核对承接结果。',
      '证据不足或需要产品取舍时把事实、待决定事项交回原单；调查本身不修改仓库。',
    ].join('\n'),
    requested_task_type: 'research', declared_domain: 'research', mutation_intent: 'read_only',
    metadata: { coding_investigation: contract }, task: { project_id: projectId, goal_id: goalId, trigger_source: 'user_headed',
      priority: parsed.entities?.priority || 'P1' },
  }, null, { [trustedCodingInvestigation]: contract });
  return deduplicated ? replay(task) : result(task, { status: 'investigating' });
}
