import { parseAndCreate, parseIntent } from '../intent.js';
import { hasConfiguredInternalAuth, internalAuthOrLoopback } from '../middleware/internal-auth.js';

export async function createFromAuthorizedIntent(req, res, input, options, parsed) {
  let expectedScope;
  parsed ??= await parseIntent(input, options);
  if (parsed.codingRequest?.write && options?.createTasks !== false) {
    const preview = await parseAndCreate(input, { ...options, createTasks: false }, parsed);
    if (preview.codingIntake.status !== 'ready') return preview;
    expectedScope = preview.codingIntake.scopeEvidence;

    // This middleware either admits the request synchronously or sends its own error response.
    let authorized = false;
    internalAuthOrLoopback(req, res, () => { authorized = true; });
    if (!authorized) return null;
  }
  return parseAndCreate(input, options, parsed, expectedScope);
}

export async function handleCodingChat(req, message) {
  if (!message.trim() || message.trim().length > 10000) return null;
  const parsed = await parseIntent(message);
  if (!parsed.codingRequest) return null;

  const authorized = parsed.codingRequest.write && hasConfiguredInternalAuth(req);
  const { created, codingIntake } = await parseAndCreate(message, { createTasks: authorized }, parsed);
  const result = { intent: parsed.intentType, routing_level: 0, codingIntake };
  if (created.tasks.length) {
    return { ...result, task_id: created.tasks[0].id, reply: `已登记编码任务 ${created.tasks[0].id}。` };
  }
  if (parsed.codingRequest.write && !authorized) {
    result.codingIntake = {
      ...codingIntake, status: 'read_only', missingContext: [...codingIntake.missingContext, 'caller_authorization'],
    };
    return { ...result, reply: '此对话没有已验证的编码写入权限，编码请求保持只读。' };
  }
  return { ...result, reply: '本次编码请求保持只读，未登记开发任务。' };
}
