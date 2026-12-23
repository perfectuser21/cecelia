import { reviewLinkLabels } from './toonflow-link-review.js';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const LEGACY = 'coding_pathway_prep_prd';
const FOLLOW_UP_KEY = 'toonflow_follow_up';

export function hasToonflowPlan(result) {
  return result != null && (Object.hasOwn(result, LEGACY) || Object.hasOwn(result, FOLLOW_UP_KEY));
}

const { matchesToonflowCodingPayload } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const FOLLOW_UP = /(?:^|[。！？；][」』”’"]?)(?:\s*(?:结单|合并|完成)(?:后|时)[，, ]*)?\s*(?:请\s*)?(?:自动\s*)?(?:登记|创建|派发)\s*(?:一条|一个)?\s*(?:下一棒|后续任务)/u;
const ENGLISH_FOLLOW_UP = /(?:^|[.!?;][”’"]?)\s*(?:(?:after (?:merging|completion)|on completion),?\s+)?(?:please\s+)?(?:automatically\s+)?(?:register|create|dispatch)\s+(?:(?:a|the)\s+)?(?:follow-up task|next task)\b/iu;
const boundedText = (value, max) => typeof value === 'string' && value.length <= max && value.trim().length > 0;

function dispatchStep(step) {
  return step?.kind === 'dispatch_headless' && boundedText(step.title, 200)
    && boundedText(step.detail, 2000) && (Object.keys(step).length === 3
      || (Object.keys(step).length === 4 && reviewLinkLabels(step.link_review) !== null));
}

export const nativeFollowUpSql = `(tasks.result->'ship_candidate' ? 'dod_evidence'
  AND (tasks.result ? '${FOLLOW_UP_KEY}' OR tasks.result #> '{${LEGACY},next_steps,0}' IS NOT NULL
    OR to_jsonb(tasks)->>'description' ~ $request$${FOLLOW_UP.source}$request$
    OR to_jsonb(tasks)->>'description' ~* $request$${ENGLISH_FOLLOW_UP.source.replace('\\b', '\\y')}$request$))`;

export function toonflowFollowUpRequest(task) {
  const match = FOLLOW_UP.exec(task.description) ?? ENGLISH_FOLLOW_UP.exec(task.description);
  if (!match) return null;
  return match.input.slice(match.index + match[0].length).split(/[。！？；!?;]|\.(?=\s|$)/u, 1)[0];
}

export function readToonflowPreparation(task, result = task.result) {
  if (!hasToonflowPlan(result)) return null;
  const legacy = Object.hasOwn(result, LEGACY);
  if (legacy && Object.hasOwn(result, FOLLOW_UP_KEY)) return null;
  const plan = result[legacy ? LEGACY : FOLLOW_UP_KEY];
  if (plan?.schema_version !== 1 || plan.task_id !== task.id || !boundedText(plan.actor, 200)
    || typeof plan.run_id !== 'string' || !UUID.test(plan.run_id) || !Array.isArray(plan.next_steps) || plan.next_steps.length > 20
    || (plan.next_steps.length > 0) !== (toonflowFollowUpRequest(task) !== null) || !plan.next_steps.every(dispatchStep)) return null;
  if (legacy ? Object.keys(plan).length !== 6 || !boundedText(plan.prd, 16000)
    : Object.keys(plan).length !== 5 || !plan.next_steps.length) return null;
  return plan;
}

export function invalidToonflowFollowUp(task) {
  return (toonflowFollowUpRequest(task) !== null || hasToonflowPlan(task.result)) && !readToonflowPreparation(task);
}

export function toonflowPreparationMutationError(task, patch, status) {
  if (!hasToonflowPlan(patch)) return null;
  if (hasToonflowPlan(task.result)) {
    if ([LEGACY, FOLLOW_UP_KEY].every(key => !Object.hasOwn(patch, key)
      || (Object.hasOwn(task.result, key) && isDeepStrictEqual(task.result[key], patch[key])))) return null;
    return { code: 'TOONFLOW_PREPARATION_IMMUTABLE', error: '原任务的下一棒已冻结' };
  }
  const next = readToonflowPreparation(task, patch);
  if (task.status !== 'in_progress' || task.result?.ship_terminal || (status !== undefined && status !== 'in_progress')
    || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !matchesToonflowCodingPayload(task.payload) || !next
    || next.actor !== task.claimed_by || next.run_id !== task.payload.current_run_id) {
    return { code: 'TOONFLOW_PREPARATION_INVALID', error: '下一棒须由原需求明确授权并绑定原任务、当前认领人与运行' };
  }
  return null;
}
