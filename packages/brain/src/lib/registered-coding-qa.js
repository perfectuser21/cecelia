import { directory } from '../execution-directory/directory.js';
import { hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { isIsolatedRuntime } from '../runtime-safety.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate, verifyRegisteredWorkerCandidate } from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { advanceRegisteredQaAuthor, retireSupersededQaAuthors } from './registered-qa-author.js';
import { recordCodingQaFailure } from './coding-qa-failure.js';

// Eligible repositories come from the current instance's grants. Candidate reads and the Worker both recheck them.
export function createRegisteredCodingQaJob({isolated=isIsolatedRuntime, dispatch=dispatchCodingQa,
  verifyCandidate=verifyRegisteredWorkerCandidate, publicKey=process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY}={}) {
  return async pool => {
    if (isolated()) return {started:0};
    await retireSupersededQaAuthors(pool);
    const grants = directory.current()?.nodes.find(node=>node.canonical_id === 'us-mac-m4')?.grants ?? [];
    const repos = [...new Set(grants.filter(grant=>grant.profile_id === 'managed-coding-registered')
      .flatMap(grant=>grant.repo_scope ?? []))].filter(repo=>hasRegisteredGrants(repo));
    if (!repos.length) return {started:0};
    const {rows} = await pool.query(`SELECT id,payload,result FROM tasks WHERE status='in_progress' AND task_type='codex_dev'
      AND executor_kind='external-worker' AND payload->>'base_repo' = ANY($1::text[])
      AND result->'ship_candidate'->>'repo'=payload->>'base_repo'
      AND result->'ship_candidate'->>'pr_state'='OPEN'
      AND (result #>> '{coding_pathway_qa_failure,head}' IS DISTINCT FROM result #>> '{ship_candidate,head_sha}'
        OR result #>> '{coding_pathway_qa_failure,code}'='CODING_MERGE_INDEPENDENT_CASE_MISSING')
      ORDER BY updated_at,id`,[repos]);
    let started=0, unavailable=0;
    for (const observed of rows) {
      try {
        const shipped=observed.result.ship_candidate;
        const candidate={repo:shipped.repo,pr:shipped.pr_number,head:shipped.head_sha,url:shipped.pr_url,base:observed.payload.base_sha};
        const matches=await findCodingMergeCandidates(pool,candidate,true);
        if (matches.length!==1 || matches[0].id!==observed.id) continue;
        const task=matches[0], receipt=verifyCodingMergeCandidate(task,candidate);
        if (!receipt || readIndependentE2E(task,candidate,publicKey,receipt.pending_criteria)
          || !await verifyCandidate(pool,task,candidate,candidate.base)) continue;
        const authored = await advanceRegisteredQaAuthor({pool,task,candidate,dispatch});
        if (authored !== null) {
          if (authored) started++;
          continue;
        }
        const worker=await dispatch({pool,task,candidate,action:'inspect'});
        if (worker.status==='not_found') {
          await dispatch({pool,task,candidate,action:'start'});
          started++;
        } else if (worker.status==='exited') {
          await recordCodingQaFailure(pool,task,candidate,worker);
        }
      } catch { unavailable++; }
    }
    return {started,unavailable};
  };
}
