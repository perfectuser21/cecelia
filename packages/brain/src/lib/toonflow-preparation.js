import { reviewLinkLabels } from './toonflow-link-review.js';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

export const TOONFLOW_PREPARATION = 'coding_pathway_prep_prd';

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

export function readToonflowPreparation(task, plan = task.result?.[TOONFLOW_PREPARATION]) {
  const { description = '' } = task;
  const followUp = FOLLOW_UP.test(description) || ENGLISH_FOLLOW_UP.test(description);
  if (plan?.schema_version !== 1 || plan.task_id !== task.id || !boundedText(plan.actor, 200)
    || Object.keys(plan).length !== 6 || !UUID.test(plan.run_id ?? '') || !boundedText(plan.prd, 16000)
    || !Array.isArray(plan.next_steps) || plan.next_steps.length > 20
    || (plan.next_steps.length > 0) !== followUp || !plan.next_steps.every(dispatchStep)) return null;
  return plan;
}

export function toonflowPreparationMutationError(task, patch, status) {
  if (!patch || !Object.hasOwn(patch, TOONFLOW_PREPARATION)) return null;
  const old = task.result?.[TOONFLOW_PREPARATION];
  const next = patch[TOONFLOW_PREPARATION];
  if (old != null && isDeepStrictEqual(old, next)) return null;
  if (old != null) {
    return { code: 'TOONFLOW_PREPARATION_IMMUTABLE', error: '原任务的 PrepPRD 和下一棒已经登记' };
  }
  if (task.status !== 'in_progress' || task.result?.ship_terminal || (status !== undefined && status !== 'in_progress')
    || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !matchesToonflowCodingPayload(task.payload) || !readToonflowPreparation(task, next)
    || next.actor !== task.claimed_by || next.run_id !== task.payload.current_run_id) {
    return { code: 'TOONFLOW_PREPARATION_INVALID', error: 'PrepPRD 须绑定原任务、当前认领人与运行，并记录原需求明确授权的复核任务' };
  }
  return null;
}
