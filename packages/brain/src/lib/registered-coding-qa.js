import { workspaceDirect } from '../../scripts/fleet-worker/poteto-qa-mixed-plan.mjs';
import { directory } from '../execution-directory/directory.js';
import { hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { isIsolatedRuntime } from '../runtime-safety.js';
import {
  findCodingMergeCandidates, verifyCodingMergeCandidate, verifyHeadedQaCandidate, verifyRegisteredWorkerCandidate,
} from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { advanceRegisteredQaAuthor, retireSupersededQaAuthors } from './registered-qa-author.js';
import { recordCodingQaFailure } from './coding-qa-failure.js';
import author from '../../scripts/fleet-worker/qa-author-contract.cjs';

const missingCase = 'CODING_MERGE_INDEPENDENT_CASE_MISSING';

async function advanceHeadedAuthor({pool, task, candidate, dispatch, advanceAuthor}) {
  const failure = task.result.coding_pathway_qa_failure;
  if (failure?.code !== missingCase || failure.head !== candidate.head || failure.base !== candidate.base) return false;
  const retry = failure.retry;
  if (retry != null && (typeof retry !== 'string' || !/^[1-9][0-9]{0,19}$/.test(retry))) return false;
  const repairCandidate = { ...candidate, headedCaseRepair: true };
  const prior = { ...repairCandidate, ...(retry != null && { retry }) };
  // 仅复查已有验收运行。作者子任务的身份单独生成，不可沿用来源摘要。
  if (Object.hasOwn(failure,'authority_digest')) {
    const digest = failure.authority_digest;
    const binding = author.authorBinding(task);
    if (!binding || binding.repo !== author.CECELIA_REPO || typeof digest !== 'string'
      || !/^[a-f0-9]{64}$/.test(digest)) return false;
    const seed = [task.id,null,task.claimed_by,binding.repo,binding.pr,binding.base,binding.head,digest,binding.criteria_sha256];
    if (retry != null) seed.push(retry);
    if (author.qaRunId(seed) !== binding.failed_qa_run_id) return false;
    prior.authority_digest = digest;
  }
  const worker = await dispatch({ pool, task, candidate: prior, action: 'inspect' });
  if (worker.status === 'not_found') {
    if (prior.authority_digest) return false;
    await dispatch({pool, task, candidate: prior, action: 'start'});
    return true;
  }
  if (worker.status !== 'exited') return false;
  const bound = author.authorBinding(task);
  if (!bound) {
    await recordCodingQaFailure(pool, task, prior, worker);
    return false;
  }
  if (worker.exit_code !== 78 || worker.signal !== null || worker.run_id !== bound.failed_qa_run_id
    || worker.repo !== bound.repo || worker.development_run_id !== null
    || worker.authority_digest !== prior.authority_digest || worker.criteria_sha256 !== bound.criteria_sha256) throw Error('headed_qa_failure_receipt_mismatch');
  // 作者身份不包含来源。只有核验过旧运行的正式重试才能重新绑定该摘要。
  return advanceAuthor({pool, task, candidate:repairCandidate, dispatch,
    ...(prior.authority_digest && {retryAuthorityDigest: prior.authority_digest})});
}

// Eligible repositories come from the current instance's grants. Candidate reads and the Worker both recheck them.
export function createRegisteredCodingQaJob({isolated=isIsolatedRuntime, dispatch=dispatchCodingQa,
  verifyCandidate=verifyRegisteredWorkerCandidate, verifyHeadedCandidate=verifyHeadedQaCandidate,
  advanceAuthor=advanceRegisteredQaAuthor, publicKey=process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY}={}) {
  return async pool => {
    if (isolated()) return {started:0};
    await retireSupersededQaAuthors(pool);
    const grants = directory.current()?.nodes.find(node=>node.canonical_id === 'us-mac-m4')?.grants ?? [];
    const repos = [...new Set(grants.filter(grant=>grant.profile_id === 'managed-coding-registered')
      .flatMap(grant=>grant.repo_scope ?? []))].filter(repo=>hasRegisteredGrants(repo));
    const {rows} = await pool.query(`SELECT id,payload,result FROM tasks
      WHERE status='in_progress' AND result #>> '{ship_candidate,pr_state}'='OPEN' AND (
        (task_type='codex_dev' AND executor_kind='external-worker' AND payload->>'base_repo' = ANY($1::text[])
          AND result #>> '{ship_candidate,repo}'=payload->>'base_repo'
          AND (result #>> '{coding_pathway_qa_failure,head}' IS DISTINCT FROM result #>> '{ship_candidate,head_sha}'
            OR result #>> '{coding_pathway_qa_failure,code}'=$2))
        OR (task_type='dev' AND executor_kind='headed-session'
          AND ((payload->>'repo'='cecelia' AND result #>> '{ship_candidate,repo}'=$3)
            OR (payload->>'repo'='zenithjoy-workspace' AND result #>> '{ship_candidate,repo}'=$4))
          AND result #>> '{coding_pathway_qa_failure,code}'=$2
          AND result #>> '{coding_pathway_qa_failure,head}'=result #>> '{ship_candidate,head_sha}'))
      ORDER BY updated_at,id`,[repos,missingCase,author.CECELIA_REPO, 'perfectuser21/zenithjoy-workspace']);
    const eligible = rows.filter(row => {
      const repo = row.result?.ship_candidate?.repo;
      return repo === author.headedRepo(row) || repos.includes(repo);
    });
    if (!repos.length && !eligible.length) return {started:0};
    let started=0, unavailable=0;
    for (const observed of eligible) {
      try {
        const shipped=observed.result.ship_candidate;
        const headed = shipped.repo === author.headedRepo(observed);
        const base = headed ? observed.result.coding_pathway_qa_failure.base : observed.payload.base_sha;
        const candidate={repo:shipped.repo,pr:shipped.pr_number,head:shipped.head_sha,url:shipped.pr_url,base};
        const matches=await findCodingMergeCandidates(pool,candidate,true);
        if (matches.length!==1 || matches[0].id!==observed.id) continue;
        const task=matches[0], receipt=verifyCodingMergeCandidate(task,candidate);
        if (!receipt || readIndependentE2E(task,candidate,publicKey,receipt.pending_criteria)) continue;
        const ordinary = shipped.repo === author.CECELIA_REPO && !receipt.pending_criteria?.length;
        if (headed) {
          if (ordinary || workspaceDirect({ identity: candidate, developmentRunId: null,
            acceptance: task.result.coding_pathway_selection.acceptance, stagePending: receipt.pending_criteria ?? [] })) continue;
          if (!await verifyHeadedCandidate(pool, task, candidate, base)) continue;
          if (await advanceHeadedAuthor({pool,task,candidate,dispatch,advanceAuthor})) started++;
          continue;
        }
        if (!await verifyCandidate(pool,task,candidate,base)) continue;
        const authored = ordinary ? null : await advanceAuthor({pool,task,candidate,dispatch});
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
