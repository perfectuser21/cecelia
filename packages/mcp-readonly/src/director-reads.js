import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export class DirectorReadError extends Error {
  constructor(code) {
    super(code === 'DIRECTOR_VERSION_MISMATCH' ? '现役版本不符' : '无法按指定候选自动读取');
    this.code = code;
  }
}

const id = z.guid();
const taskRef = { project_id: id, task_id: id };
const page = {
  limit: z.int().min(1).max(20).default(10),
  offset: z.int().min(0).max(100000).default(0),
};
const short = z.string().max(256);
const instant = z.iso.datetime({ offset: true }).nullish();
export const taskHead = z.object({
  id, project_id: id, area_id: id.nullish(), title: z.string().max(1024),
  status: short, priority: short.nullish(), task_type: short.nullish(),
  started_at: instant, pr_merged_at: instant, updated_at: instant, completed_at: instant,
});

function slice(rows, { offset, limit }) {
  return {
    items: rows.slice(offset, offset + limit),
    next_offset: rows.length > offset + limit ? offset + limit : null,
  };
}

const step = z.object({ kind: short.optional(), title: short.optional() })
  .refine(item => item.kind || item.title);
const resultFields = z.object({
  status: short.nullish(),
  summary: z.string().transform(s => s.slice(0, 1500)).nullish(),
  handoff: z.object({
    task_id: id.nullish(), verdict: short.nullish(), created_at: instant,
    next_steps: z.array(z.unknown()).transform(steps => steps.slice(0, 10)
      .map(s => step.safeParse(typeof s === 'string' ? { title: s } : s))
      .filter(s => s.success).map(s => s.data)).optional(),
  }).nullish(),
  pending_resume: z.object({ status: short, created_at: instant }).nullish(),
});

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const identity = z.object({
  schema_version: z.literal(1), task_id: id, actor: short.min(1),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), pr_number: z.int().positive(),
  pr_url: z.string(), head_sha: sha,
});
const candidate = identity.extend({
  stage: z.literal('candidate'), pr_state: z.literal('OPEN'), merged: z.literal(false),
});
const terminal = identity.extend({
  pr_state: z.literal('MERGED'), merge_sha: sha, pending_criteria: z.array(z.unknown()),
});

const mergedCandidate = z.object({ head_sha: sha, merge_sha: sha, pr_number: z.int().positive() });
const automation = z.strictObject({ ...mergedCandidate.shape, director_sha: sha });
const delivery = z.object({
  task_id: id, project_id: id, head_sha: sha, merge_sha: sha, receipt_id: z.uuid(),
  delivered_at: z.iso.datetime({ offset: true }), channel: z.literal('project_task'),
});

const receipt = z.union([
  delivery.extend({ mode: z.literal('authorized_automation').optional() }),
  delivery.extend({
    mode: z.literal('machine_consumer'), user_read: z.literal(false), director_sha: sha,
    pr_number: z.int().positive(), result_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);

const publicReasons = new Set([
  'project_director', 'needs_review', 'dependency_failed', 'dependency_blocked', 'map_stale',
  'foundation_needs_review', 'foundation_execution_unknown', 'foundation_dbos_execution_unknown',
  'foundation_workflow_verification_required', 'foundation_checker_needs_review',
  'foundation_worker_source_drift', 'foundation_worker_auth_profile_missing',
  'foundation_native_agent_required', 'escalation_graceful_degrade', 'escalation_emergency_brake',
]);

const deliveryProtocolConflicts = [
  ['execution_protocol_conflict', 'delivery_blocker', 'DIRECTOR_PR_REQUIRED_CONFLICT'],
  ['protocol_incompatible_no_pr', 'protocol_blocker', 'CODING_PATHWAY_VERIFICATION_INVALID'],
];

const verifiedExitFields = z.object({
  exit_code: z.int().min(1).max(255),
  signal: z.enum(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE',
    'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGXCPU', 'SIGXFSZ']).nullable(),
  candidate_registered: z.boolean(),
  pr_resume_scope: z.enum(['frozen_f1', 'not_frozen', 'unavailable']).optional().catch(undefined),
});

function blockedDiagnostic(row) {
  if (row.status === 'blocked' && row.task_type === 'codex_dev'
    && row.blocked_reason === 'managed_coding_worker_exited' && row.managed_coding_exit?.state === 'verified_exited') {
    const exit = verifiedExitFields.safeParse(row.managed_coding_exit);
    const missing = exit.success && !exit.data.candidate_registered;
    return { reason: 'managed_coding_worker_exited', diagnostic: {
      stage: 'worker_execution',
      next_step: missing ? 'verify_candidate_registration' : 'review_execution_evidence',
      evidence_missing: missing ? ['ship_candidate'] : [],
      ...(exit.success && {
        exit_code: exit.data.exit_code, signal: exit.data.signal,
        recovery: missing ? 'candidate_missing' : 'candidate_review_required',
        ...(missing && exit.data.pr_resume_scope && { pr_resume_scope: exit.data.pr_resume_scope }),
      }),
    } };
  }
  const matched = deliveryProtocolConflicts.some(([reason, receipt, code]) =>
    row.blocked_reason === reason && row.result?.[receipt]?.code === code);
  if (matched) return {
    reason: 'sandbox_without_pr_conflicts_with_required_pr_delivery',
    diagnostic: {
      stage: 'delivery_verification',
      next_step: 'align_delivery_contract',
      evidence_missing: [],
      requested_delivery: 'sandbox_without_pr',
      required_delivery: 'pr_delivery',
    },
  };
  return {
    reason: 'reason_unavailable',
    diagnostic: {
      stage: 'unknown',
      next_step: 'inspect_execution_evidence',
      evidence_missing: ['recognized_reason_code', 'recognized_result_receipt'],
    },
  };
}

function isFoundationWorkflow(row) {
  return row.task_type === 'workflow_dispatch' && (
    row.payload?.director_request_id || row.payload?.commander_protocol === 'commander-foundation-v1' ||
    row.result?.foundation_runner || row.result?.foundation_reconciliation
  );
}

function progress(row) {
  if (row.status === 'dep_failed') return { phase: row.status, reason: 'dependency_failed' };
  if (row.status === 'quota_exhausted') return { phase: row.status, reason: 'quota_exhausted' };
  if (['blocked', 'paused', 'failed', 'canceled', 'cancelled', 'quarantined'].includes(row.status)) {
    const reason = [row.blocked_detail?.reason, row.blocked_detail?.reason_code, row.blocked_reason,
      row.error_message].find(code => publicReasons.has(code));
    return reason ? { phase: row.status, reason } : { phase: row.status, ...blockedDiagnostic(row) };
  }
  if (row.status !== 'in_progress') return { phase: row.status };
  if (isFoundationWorkflow(row)) {
    const runner = row.result?.foundation_runner;
    if (runner?.run_id && row.result?.foundation_agent_process?.run_id === runner.run_id) {
      return { phase: 'agent_exited' };
    }
    return { phase: runner?.run ? 'running' : runner ? 'preflight' : 'in_progress' };
  }
  if (row.result?.ship_terminal) return { phase: 'merged' };
  if (row.result?.ship_candidate) return { phase: 'candidate' };
  const phase = row.payload?.run_status;
  return { phase: ['running', 'triggered'].includes(phase) ? phase : 'in_progress' };
}

const reconciliation = z.union([
  z.object({
    run_id: id, status: z.enum(['completed', 'blocked', 'failed']),
    result_sha256: z.string().regex(/^[a-f0-9]{64}$/), verified_at: z.iso.datetime({ offset: true }),
  }),
  z.object({ run_id: id, status: z.literal('failed'), dbos_status: z.literal('NOT_STARTED') }),
]);
export const verdict = z.object({ task_id: id, verdict: z.enum(['PASS', 'FAIL', 'PASS+NOTES', 'NEEDS_INPUT']) });

function workflowResult(row) {
  const data = row.result ?? {};
  const result = { missing: [] };
  if (data.foundation_reconciliation) {
    const proof = reconciliation.parse(data.foundation_reconciliation);
    if (data.foundation_runner?.task_id !== row.id || proof.run_id !== data.foundation_runner.run_id ||
        proof.status !== row.status) throw new Error('工作流运行记录不匹配');
    result.foundation_reconciliation = proof;
  } else {
    result.missing.push('foundation_reconciliation');
  }
  if (data.handoff) {
    const handoff = verdict.parse(data.handoff);
    if (handoff.task_id !== row.id) throw new Error('交接归属不匹配');
    result.handoff = handoff;
  } else {
    result.missing.push('handoff');
  }
  return result;
}

const proofIdentity = {
  task_id: z.uuid(), project_id: z.uuid(), proof_id: z.uuid(), proof_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  ...mergedCandidate.shape,
};
const historicalReceipt = z.strictObject({
  mode: z.literal('historical_delivery'), ...proofIdentity, director_sha: sha, receipt_id: z.uuid(),
  delivered_at: z.iso.datetime(),
});
const historicalProof = z.strictObject({
  schema_version: z.literal('historical-delivery/v1'), ...proofIdentity,
  prepared_at: z.iso.datetime(), repo: z.literal('perfectuser21/cecelia'), pr_url: z.string(), original_sha: sha,
  paths: z.array(z.string().max(256).refine(path =>
    path.split('/').every(part => /^[a-z0-9_-][a-z0-9._-]*$/i.test(part)))).length(7),
  pending_criteria: z.tuple([]), receipt: historicalReceipt.optional(),
});

function historicalResult(row) {
  const proof = historicalProof.parse(row.historical_delivery);
  const invalid = () => { throw new Error('历史验收凭据不匹配'); };
  if (row.task_type !== 'codex_dev' || row.executor_kind !== 'external-worker' ||
      row.payload?.director_request !== true || Object.hasOwn(row.payload, 'director_read_policy') ||
      row.id !== proof.task_id || row.project_id !== proof.project_id ||
      proof.pr_url !== 'https://github.com/' + proof.repo + '/pull/' + proof.pr_number ||
      new Set(proof.paths).size !== 7 || new Set([proof.original_sha, proof.head_sha, proof.merge_sha]).size !== 3 ||
      Date.parse(proof.prepared_at) > Date.now() || row.director_merge != null ||
      ['ship_candidate','ship_terminal','director_delivery','merge'].some(key => Object.hasOwn(row.result ?? {},key))) invalid();

  if (row.status === 'blocked') {
    if (row.blocked_reason !== 'managed_coding_worker_exited' || row.managed_coding_exit?.state !== 'verified_exited' ||
        row.managed_coding_exit.candidate_registered !== false || row.managed_coding_exit.exit_code !== 1 ||
        row.completed_at != null || row.pr_url != null || row.pr_status != null || row.pr_merged_at != null ||
        proof.receipt || Object.keys(row.result ?? {}).join(',') !== 'coding_pathway_selection') invalid();
    return { historical_delivery: proof, missing: ['handoff'] };
  }
  const r = proof.receipt;
  if (row.status !== 'completed' || row.blocked_reason != null || row.pr_status !== 'merged' || row.pr_url !== proof.pr_url ||
      !r || !isDeepStrictEqual(row.result?.historical_delivery, proof) ||
      Object.keys(proofIdentity).some(key => proof[key] !== r[key]) ||
      Date.parse(r.delivered_at) <= Date.parse(proof.prepared_at) || Date.parse(r.delivered_at) > Date.now()) invalid();
  const handoff = verdict.parse(row.result.handoff);
  if (handoff.task_id !== row.id || handoff.verdict !== 'PASS') invalid();
  return { historical_delivery: proof, handoff, missing: [] };
}

function deliveryResult(row) {
  if (isFoundationWorkflow(row)) return workflowResult(row);
  const result = row.payload?.director_request_id
    ? z.object({ handoff: verdict.nullish() }).parse(row.result ?? {})
    : resultFields.nullish().parse(row.result) ?? {};
  if (result.handoff?.task_id && result.handoff.task_id !== row.id) throw new Error('交接归属不匹配');
  if (!row.result?.ship_candidate && !row.result?.ship_terminal && !row.result?.director_delivery) {
    return Object.values(result).some(value => value != null) ? result : { missing: ['result'] };
  }
  const c = candidate.parse(row.result.ship_candidate);
  if (c.task_id !== row.id || c.pr_url !== `https://github.com/${c.repo}/pull/${c.pr_number}` ||
      (row.pr_url && row.pr_url !== c.pr_url)) throw new Error('候选归属不匹配');
  result.ship_candidate = { task_id: c.task_id, repo: c.repo, pr_number: c.pr_number,
    pr_url: c.pr_url, head_sha: c.head_sha, pr_state: c.pr_state };
  result.missing = [];
  if (row.result.ship_terminal) {
    const t = terminal.parse(row.result.ship_terminal);
    if (Object.keys(identity.shape).some(key => t[key] !== c[key])) throw new Error('合并归属不匹配');
    result.ship_terminal = { pr_state: t.pr_state, merge_sha: t.merge_sha,
      pending_count: t.pending_criteria.length };
  } else {
    result.missing.push('ship_terminal');
  }
  if (row.result.director_delivery) {
    const r = receipt.parse(row.result.director_delivery);
    if (r.task_id !== row.id || r.project_id !== row.project_id || r.head_sha !== c.head_sha ||
        r.merge_sha !== result.ship_terminal?.merge_sha) throw new Error('投递回执归属不匹配');
    if (r.mode === 'machine_consumer' && (r.pr_number !== c.pr_number || result.ship_terminal.pending_count !== 0 ||
        result.handoff?.verdict !== 'PASS' || result.handoff.task_id !== row.id)) throw new Error('机器验收缺少完整交付');
    result.director_delivery = r;
  }
  if (!result.handoff?.task_id || !result.handoff.verdict) result.missing.push('handoff');
  return result;
}

function emptyReason(message) {
  if (message === 'No log file associated with this task') return 'no_log_file';
  if (message === 'Log file not found on disk') return 'log_file_missing';
  return 'empty_page';
}

export function readTools({ areaId, get, project, task }) {
  function sameProject(row, projectId, taskId) {
    const t = taskHead.parse(row);
    if (t.project_id !== projectId || (t.area_id && t.area_id !== areaId) ||
        (taskId && t.id !== taskId)) throw new Error('任务归属不匹配');
    return taskId ? { ...t, ...progress(row) } : t;
  }

  return {
    find_project_request: {
      description: '按提交时的项目和 request_id 回查任务 ID。空值表示未确认，不要重发。取得 ID 后用 get_task_result 查看运行阶段、阻塞原因和结果凭证，用 get_task_dependencies 查依赖。',
      inputSchema: z.strictObject({ project_id: id, request_id: z.uuid() }),
      async run({ project_id, request_id }) {
        await project(project_id);
        const query = new URLSearchParams({ area_id: areaId, project_id });
        return z.object({ task_id: id.nullable() }).parse(
          await get(`workflow-foundation/director/requests/${request_id}?${query}`));
      },
    },
    list_tasks: {
      description: '分页读取指定项目任务的标题、状态、优先级和时间。',
      inputSchema: z.strictObject({ project_id: id, ...page }),
      async run({ project_id, limit, offset }) {
        await project(project_id);
        const rows = await get(`tasks?project_id=${project_id}&limit=${limit + 1}&offset=${offset}`);
        const items = z.array(taskHead).max(limit + 1).parse(rows)
          .map(t => sameProject(t, project_id));
        return { items: items.slice(0, limit), next_offset: items.length > limit ? offset + limit : null };
      },
    },
    get_task_result: {
      description: '读取项目任务的时间、候选、合并版本、交接、投递回执和缺项。自动化验收须有服务端对该项目、任务和候选的明确授权，调用方用 automation 指定预期候选和运行版本。要求原工作区读取时须由原工作区调用。拒绝时返回固定代码 AUTOMATION_NOT_AUTHORIZED、AUTOMATION_POLICY_RESTRICTED、CANDIDATE_MISMATCH 或 DIRECTOR_VERSION_MISMATCH；其他错误统一隐藏。机器验收仅表示独立进程已读取。投递不证明对话已读或界面已唤醒。',
      inputSchema: z.strictObject({ ...taskRef, automation: automation.optional() }),
      async run({ project_id, task_id, automation }) {
        const row = await task(project_id, task_id, true);
        const head = sameProject(row, project_id, task_id);
        if (row.historical_delivery != null || Object.hasOwn(row.result ?? {}, 'historical_delivery')) {
          if (automation) throw new DirectorReadError('AUTOMATION_POLICY_RESTRICTED');
          return { task: { ...taskHead.parse(head), phase: head.status }, result: historicalResult(row) };
        }
        const result = deliveryResult(row);
        if (row.director_merge) {
          const merge = mergedCandidate.parse(row.director_merge);
          if (merge.head_sha !== result.ship_candidate?.head_sha || merge.pr_number !== result.ship_candidate.pr_number ||
              (result.ship_terminal && merge.merge_sha !== result.ship_terminal.merge_sha)) throw new Error('合并版本不符');
          result.merge = merge;
        }
        if (automation && (row.payload?.director_request || row.payload?.director_read_policy != null)) {
          throw new DirectorReadError('AUTOMATION_POLICY_RESTRICTED');
        }
        if (automation && (row.director_merge?.automation_allowed !== true ||
            result.ship_candidate?.repo !== 'perfectuser21/cecelia')) {
          throw new DirectorReadError('AUTOMATION_NOT_AUTHORIZED');
        }
        if (automation && Object.keys(mergedCandidate.shape).some(key => automation[key] !== result.merge?.[key])) {
          throw new DirectorReadError('CANDIDATE_MISMATCH');
        }
        return { task: head, result };
      },
    },
    get_task_dependencies: {
      description: '分页读取同项目任务的前置和后续依赖。无法核实的关联仅计数。',
      inputSchema: z.strictObject({ ...taskRef, ...page, limit: z.int().min(1).max(5).default(5) }),
      async run(args) {
        const { project_id, task_id } = args;
        sameProject(await task(project_id, task_id), project_id, task_id);
        const list = z.array(z.object({ id, edge_type: short.nullish() }));
        const deps = z.object({ task_id: z.literal(task_id), blocks: list, blocked_by: list })
          .parse(await get(`tasks/${task_id}/dependencies`));
        const edges = ['blocked_by', 'blocks'].flatMap(direction =>
          deps[direction].map(edge => ({ ...edge, direction })));
        const { items, next_offset } = slice(edges, args);
        const verified = await Promise.allSettled(items.map(async edge => {
          const { title, status } = sameProject(await task(project_id, edge.id), project_id, edge.id);
          return { ...edge, title, status };
        }));
        const visible = verified.filter(v => v.status === 'fulfilled').map(v => v.value);
        return { task_id, items: visible, unverified_count: items.length - visible.length, next_offset };
      },
    },
    get_worker_status: {
      description: '分页读取共享执行机在线情况和可用槽位，不含网络地址或系统元数据。',
      inputSchema: z.strictObject(page),
      async run(args) {
        const { servers } = z.object({ servers: z.array(z.object({
          id: short, online: z.boolean(), effectiveSlots: z.number().nonnegative().nullish(),
          observed_at: instant,
        })) }).parse(await get('fleet'));
        return slice(servers, args);
      },
    },
    list_pending_decisions: {
      description: '只读列出指定项目任务等待负责人决策的问题，不执行审批。',
      inputSchema: z.strictObject({ ...taskRef, ...page }),
      async run(args) {
        const { project_id, task_id } = args;
        sameProject(await task(project_id, task_id), project_id, task_id);
        const { actions } = z.object({ success: z.literal(true), actions: z.array(z.unknown()) })
          .parse(await get('pending-actions'));
        const selected = actions.filter(a => a?.action_type === 'owner_decision' &&
          a.status === 'pending_approval' && a.context?.task_id === task_id &&
          (a.context.project_id == null || a.context.project_id === project_id) &&
          (a.context.area_id == null || a.context.area_id === areaId));
        const { items, next_offset } = slice(selected, args);
        return { task_id, next_offset, items: z.array(z.object({
          id, expires_at: instant, context: z.object({
            title: short.nullish(), question: z.string().max(2048).nullish(),
          }),
        })).parse(items) };
      },
    },
    get_task_logs: {
      description: '分页核对指定项目任务的日志行号，隐藏原文。空页区分未关联文件、文件丢失和本页无记录。',
      inputSchema: z.strictObject({ ...taskRef, ...page }),
      async run({ project_id, task_id, limit, offset }) {
        sameProject(await task(project_id, task_id), project_id, task_id);
        const raw = await get(`tasks/${task_id}/logs?limit=${limit}&offset=${offset}`);
        const parsed = z.object({ task_id: z.literal(task_id), logs: z.array(z.string()).max(20) }).parse(raw);
        return {
          task_id,
          logs: parsed.logs.map((_, i) => `第 ${offset + i + 1} 行（内容已隐藏）`),
          ...(parsed.logs.length ? {} : { reason: emptyReason(raw.message) }),
          next_offset: parsed.logs.length === limit ? offset + limit : null,
        };
      },
    },
  };
}
