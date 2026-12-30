import { z } from 'zod';

const model = z.enum(['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol']);
const effort = z.enum(['medium', 'high', 'xhigh']);
const type = z.enum(['general', 'feature', 'bug_fix', 'refactor', 'test', 'review', 'ci_followup']);
const selection = z.strictObject({ model, reasoning_effort: effort, coding_task_type: type });
export const directorOptions = selection.partial();
const review = z.object({ model, effort });
export const approvedReviewModel = value => review.safeParse(value).success;

function mapped(raw, schema, key, code) {
  try { return z.partialRecord(type, schema).parse(JSON.parse(raw ?? '{}'))[key]; }
  catch { throw Object.assign(new Error(code), { code }); }
}

// 只在新单入队时逐项选择。请求摘要保留原始显式字段，派工回执冻结实际三项。
export function codingDefaults(env, request) {
  const key = request.coding_task_type ?? 'general';
  return {
    defaultModel: request.model ?? mapped(env.DIRECTOR_CODING_MODEL_BY_TYPE, model, key, 'director_coding_model_invalid'),
    defaultEffort: request.reasoning_effort ?? mapped(env.DIRECTOR_CODING_REASONING_BY_TYPE, effort, key, 'director_coding_effort_invalid'),
  };
}

export function directorRequestOptions(payload) {
  const parsed = directorOptions.safeParse(payload?.director_request_options ?? {});
  if (!parsed.success || Object.entries(parsed.data).some(([key, value]) => payload[key] !== value)) return null;
  return parsed.data;
}

export function matchesDirectorSelection(payload, bound) {
  // 旧单没有绑定时，不能通过修改 payload 添加模型、强度或任务类型。
  if (bound === undefined) {
    return !Object.hasOwn(payload ?? {}, 'director_request_options')
      && (payload?.director_request !== true || Object.keys(selection.shape).every(key => !Object.hasOwn(payload, key)));
  }
  return selection.safeParse(bound).success && Boolean(directorRequestOptions(payload))
    && Object.keys(selection.shape).every(key => payload?.[key] === bound[key]);
}
