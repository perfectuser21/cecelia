import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const noChangeHash = value => createHash('sha256').update(value).digest('hex');
export function validNoChangeReadback(task, taskId, selection) {
  const noChange = task.result?.coding_no_change_verification;
  if (task.status === 'completed' && noChange?.schema_version === 'pstack-no-change-verified/v1') {
    const p = task.payload ?? {}, raw = noChange.report;
    let report;
    try { report = JSON.parse(raw); } catch { return false; }
    if (noChange.task_id !== taskId || noChange.run_id !== p.current_run_id || noChange.repo !== p.base_repo
      || noChange.request_hash !== p.director_request_hash || noChange.original_base !== p.base_sha
      || noChange.source !== 'native_external_independent_review' || noChange.pending_criteria?.length !== 0
      || typeof raw !== 'string' || (noChangeHash(raw) !== noChange.report_sha256)
      || report.verdict !== 'PASS' || report.task_id !== taskId || report.run_id !== noChange.run_id
      || report.baseline_sha !== noChange.baseline_sha || report.request_hash !== noChange.request_hash
      || report.verifier !== noChange.verifier || !isDeepStrictEqual(report.criteria,noChange.criteria)
      || !selection || selection.actor!==noChange.development_actor || report.verifier===noChange.development_actor
      || noChange.authority_actor===noChange.development_actor || report.approved_by!==noChange.authority_actor
      || typeof task.description!=='string' || report.original_request!==task.description
      || report.authorization_review?.decision!=='allowed'
      || report.authorization_review?.original_request_sha256!==noChangeHash(task.description)
      || report.core_verification?.conclusion!=='no_remaining_issue'
      || report.no_code_change!==true || !Array.isArray(report.pending_criteria) || report.pending_criteria.length!==0
      || !Array.isArray(report.criteria) || report.criteria.length!==selection.acceptance.length
      || !report.criteria.every((row,index)=>row?.criterion===selection.acceptance[index])
      || report.applicable_checks_complete!==true || !Array.isArray(report.applicable_checks) || !report.applicable_checks.length
      || !report.applicable_checks.every(check=>check?.result==='PASS')) return false;
    return true;
  }
  return false;
}
