import { investigateCodingRequest } from '../coding-investigation-intake.js';
import { parseAndCreate, parseIntent } from '../intent.js';
import { hasConfiguredInternalAuth, internalAuthOrLoopback } from '../middleware/internal-auth.js';

export async function createFromAuthorizedIntent(req, res, input, options, parsed) {
  let expectedScope;
  parsed ??= await parseIntent(input, options);
  if (parsed.codingRequest?.write && options?.createTasks !== false) {
    const preview = await parseAndCreate(input, { ...options, createTasks: false }, parsed);
    if (hasConfiguredInternalAuth(req)) {
      const investigation = await investigateCodingRequest(preview, options ?? {});
      if (investigation) return investigation;
    }
    if (preview.codingIntake.status !== 'ready') return preview;
    expectedScope = preview.codingIntake.scopeEvidence;

    // This middleware either admits the request synchronously or sends its own error response.
    let authorized = false;
    internalAuthOrLoopback(req, res, () => { authorized = true; });
    if (!authorized) return null;
  }
  return parseAndCreate(input, options, parsed, expectedScope);
}

const taskState = {
  pending: '待启动', queued: '正在排队', in_progress: '正在执行', blocked: '受阻', quota_exhausted: '额度已用尽',
  paused: '已暂停', quarantined: '已隔离', canceled: '已取消', cancelled: '已取消', dep_failed: '依赖任务失败',
  pending_postdeploy: '等待部署后验证', completed: '已完成', completed_no_pr: '已结束，未创建 PR',
  failed: '失败', archived: '已归档',
};

function investigationReply(intake, task) {
  const label = `只读调查 ${task.id}`;
  if (!intake.replayed) return `已登记${label}，先查明范围和验收条件。`;
  switch (intake.status) {
    case 'needs_input': return `${label} 需要补充信息。${intake.question}`;
    case 'waiting_resources': return `${label} 正在等待执行资源。`;
    case 'handed_off': return `${label} 已完成，开发任务 ${intake.childTaskId} ${taskState[intake.childStatus]}。`;
    case 'completed': return intake.handoffPending
      ? `${label} 已完成，正在等待开发任务接棒。` : `${label} 已完成，尚未确认有开发任务接棒。`;
    default: return `${label} ${taskState[task.status] ?? '状态待核实'}。`;
  }
}

export async function handleCodingChat(req, message) {
  if (!message.trim() || message.trim().length > 10000) return null;
  const parsed = await parseIntent(message);
  if (!parsed.codingRequest) return null;

  const authorized = parsed.codingRequest.write && hasConfiguredInternalAuth(req);
  const preview = await parseAndCreate(message, { createTasks: false }, parsed);
  const response = authorized ? await investigateCodingRequest(preview, {}) : null;
  const { created, codingIntake } = response ?? (authorized && preview.codingIntake.status === 'ready'
    ? await parseAndCreate(message, { createTasks: true }, parsed, preview.codingIntake.scopeEvidence) : preview);
  const result = { intent: parsed.intentType, routing_level: 0, codingIntake };
  if (created.tasks.length) {
    const [task] = created.tasks;
    return { ...result, task_id: task.id, reply: codingIntake.investigationTaskId
      ? investigationReply(codingIntake, task) : `已登记编码任务 ${task.id}。` };
  }
  if (parsed.codingRequest.write && !authorized) {
    result.codingIntake = {
      ...codingIntake, status: 'read_only', missingContext: [...codingIntake.missingContext, 'caller_authorization'],
    };
    return { ...result, reply: '此对话没有已验证的编码写入权限，编码请求保持只读。' };
  }
  return { ...result, reply: '本次编码请求保持只读，未登记开发任务。' };
}
