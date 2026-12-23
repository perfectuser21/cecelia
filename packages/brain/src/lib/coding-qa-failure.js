import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
export const CODING_QA_FAILURE = 'coding_pathway_qa_failure';

const failureCodes = new Map([
  [78, 'CODING_MERGE_INDEPENDENT_CASE_MISSING'],
  [null, 'CODING_MERGE_INDEPENDENT_RUN_INTERRUPTED'],
]);

export function failureCode(exitCode) {
  return failureCodes.get(exitCode) ?? 'CODING_MERGE_INDEPENDENT_RUN_FAILED';
}

export async function recordCodingQaFailure(pool, task, candidate, worker) {
  if (worker.status !== 'exited' || worker.exit_code === 0 || worker.exit_code === undefined) return;
  const { pr, head, base, retry } = candidate;
  const developmentRunId = task.payload?.current_run_id ?? null;
  const expectedRepo = author.headedAuthorTask(task) ? author.headedRepo(task) : task.payload?.base_repo;
  const failure = {
    code: failureCode(worker.exit_code),
    ...(candidate.authority_digest !== undefined && {authority_digest:candidate.authority_digest}),
    pr, head, base, development_run_id: developmentRunId, run_id: worker.run_id,
    exit_code: worker.exit_code, retry: retry ?? null,
    ...(worker.repo === expectedRepo && worker.development_run_id === developmentRunId
      && worker.criteria_sha256 && worker.criteria_sha256 === author.criteriaDigest(task.result?.coding_pathway_selection?.acceptance)
      && { repo:worker.repo, criteria_sha256:worker.criteria_sha256 }),
  };
  if (expectedRepo === author.CECELIA_REPO && author.headedAuthorTask(task)
    && Object.hasOwn(task.result, CODING_QA_FAILURE)) {
    const previous = task.result[CODING_QA_FAILURE];
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return;
    const { history = [], ...last } = previous;
    if (!Array.isArray(history)) return;
    if (last.run_id === failure.run_id || history.some(row => row?.run_id === failure.run_id)) return;
    failure.history = [...history, last];
  }
  await pool.query(
    `UPDATE tasks SET result = jsonb_set(result, '{coding_pathway_qa_failure}', $2::jsonb), updated_at = NOW()
     WHERE id = $1 AND status = 'in_progress' AND payload IS NOT DISTINCT FROM $3::jsonb
       AND claimed_by IS NOT DISTINCT FROM $4 AND result = $5::jsonb
       AND result->'coding_pathway_qa_failure' IS DISTINCT FROM $2::jsonb
       AND (result #>> '{coding_pathway_qa_failure,head}' IS DISTINCT FROM $6
         OR result #>> '{coding_pathway_qa_failure,base}' IS DISTINCT FROM $7
         OR result #>> '{coding_pathway_qa_failure,development_run_id}' IS DISTINCT FROM $8
         OR ($2::jsonb ? 'criteria_sha256' AND result #>> '{coding_pathway_qa_failure,criteria_sha256}' IS DISTINCT FROM $2::jsonb->>'criteria_sha256')
         OR COALESCE(CASE WHEN result #>> '{coding_pathway_qa_failure,retry}' ~ '^[1-9][0-9]{0,19}$'
           THEN (result #>> '{coding_pathway_qa_failure,retry}')::numeric END, 0) <= $9::numeric)`,
    [task.id, failure, task.payload, task.claimed_by ?? null, task.result, head, base, developmentRunId, retry ?? '0'],
  );
}
