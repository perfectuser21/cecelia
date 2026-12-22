import { splitMainReadback } from './poteto-qa-mixed-readback.mjs';
import { isBoundProtectedCriterion, selectProtectedCase, WORKSPACE_QA_REPO } from './poteto-qa-cases.mjs';

export function mixedPlan({ identity, acceptance, stagePending, developmentRunId }) {
  if (identity?.repo !== WORKSPACE_QA_REPO || developmentRunId !== null
    || !Array.isArray(stagePending) || stagePending.length !== 1
    || !Array.isArray(acceptance) || acceptance.length < 2) return null;
  const [criterion] = stagePending;
  if (acceptance.filter(item => item === criterion).length !== 1
    || isBoundProtectedCriterion(identity.repo, criterion)
    || selectProtectedCase(identity.repo, criterion, null, { task_id: identity.task_id, candidate_revision: identity.head })) return null;
  try { return splitMainReadback(criterion); } catch { return null; }
}

export function workspaceDirect(context) {
  return context.identity.repo === WORKSPACE_QA_REPO && context.developmentRunId === null
    && !context.acceptance?.some(item => isBoundProtectedCriterion(context.identity.repo, item)
      || selectProtectedCase(context.identity.repo, item, null, context.identity))
    && (!context.stagePending.length || Boolean(mixedPlan(context)));
}

export function hasMainReadback({ identity, stagePending, developmentRunId }) {
  return identity.repo === WORKSPACE_QA_REPO && developmentRunId === null
    && stagePending?.some(item => typeof item === 'string' && item.includes('主线读回'));
}
