const deny = () => { throw Object.assign(Error('MANAGED_RESUME_UNCONFIRMED'), {code:'MANAGED_RESUME_UNCONFIRMED'}); };
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
export function verifyReport(input, task, report) {
  const w=report?.workspace_inspection, l=report?.lineage_inspection, review=report?.evidence_review;
  if (report?.schema_version!=='managed-resume-review/v1' || report.task_id!==task.id
    || report.run_id!==input.run_id || report.claimer!==input.claimer || report.claim_epoch!==input.claim_epoch
    || report.approved_by!==input.authority_claimer || report.verdict!=='PASS'
    || w?.actor!==input.authority_claimer || w.repo!==task.payload.base_repo || w.branch!==task.payload.branch
    || w.head!==task.payload.base_sha || w.clean!==true || !text(w.path) || !w.path.startsWith('/')
    || l?.actor!==input.authority_claimer || l.task_id!==task.id || l.run_id!==input.run_id
    || l.claimer!==input.claimer || l.claim_epoch!==input.claim_epoch || l.verified!==true
    || review?.actor!==input.authority_claimer || review.result!=='PASS' || review.method!=='sha256'
    || !Array.isArray(review.entries) || ![w,l].every(e=>text(e.evidence) && digest(e.evidence_sha256)
      && review.entries.some(x=>x?.ref===e.evidence && x.sha256===e.evidence_sha256 && x.verified===true))) deny();
}
