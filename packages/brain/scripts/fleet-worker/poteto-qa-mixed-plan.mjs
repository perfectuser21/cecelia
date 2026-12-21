import {splitMainReadback} from './poteto-qa-mixed-readback.mjs';
import {isBoundProtectedCriterion,selectProtectedCase,WORKSPACE_QA_REPO} from './poteto-qa-cases.mjs';

// 原文是全流程唯一登记键。只识别可单独读回的子句，不能据此免除合前独立运行。
export function mixedPlan({identity,acceptance,stagePending,developmentRunId}={}) {
  if(identity?.repo!==WORKSPACE_QA_REPO || developmentRunId!==null ||
    !Array.isArray(stagePending) || stagePending.length!==1 ||
    !Array.isArray(acceptance) || acceptance.length<2) return null;
  const [criterion]=stagePending;
  if(typeof criterion!=='string' || acceptance.filter(c=>c===criterion).length!==1 ||
    isBoundProtectedCriterion(identity.repo,criterion) ||
    selectProtectedCase(identity.repo,criterion,null,{task_id:identity.task_id,candidate_revision:identity.head})) return null;
  try { return splitMainReadback(criterion); } catch { return null; }
}
