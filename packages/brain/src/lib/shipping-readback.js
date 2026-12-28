import { isDeepStrictEqual } from 'node:util';

// 仅供合并准入。after_merge 是独立报告明确列出的原单后置项，不能写成完成证据。
export function verifiedReadbackPlan(task, proof) {
  const { payload, result } = task;
  const candidate = result.ship_candidate;
  const criteria = result.coding_pathway_selection?.acceptance;
  const pending = proof.pending_criteria;
  if (candidate.repo !== 'perfectuser21/cecelia' || task.task_type !== 'dev' ||
      task.executor_kind !== 'headed-session' || payload.headed_manual !== 'true' ||
      payload.orchestrator !== 'headed-session' || payload.current_run_id != null ||
      !Array.isArray(criteria) || !pending.length || pending.length >= criteria.length ||
      !pending.every(key => /^(?:经主线保护)?(?:发布|部署|上线)后只读(?:确认|核对|验证)\S/u.test(key))) return false;
  const reports = candidate.evidence.filter(item => Object.hasOwn(item, 'verifier'));
  if (reports.length !== 1) return false;
  const [report] = reports;
  return Number.isSafeInteger(report.comment_id) && report.comment_id > 0 &&
    report.verifier === proof.verifier && report.head_sha === proof.head_sha && report.base_sha === proof.base &&
    isDeepStrictEqual(report.after_merge, pending) &&
    criteria.every(key => pending.includes(key) ? !Object.hasOwn(candidate.dod_evidence, key)
      : candidate.dod_evidence[key] === report.sha256);
}
