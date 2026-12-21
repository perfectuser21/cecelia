import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readMainMerge} from '../../scripts/fleet-worker/poteto-qa-mixed-readback.mjs';
import {isDeepStrictEqual} from 'node:util';
import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import {codingPathwayCandidateVerification, hasCompleteCodingPathwayEvidence, WORKSPACE_DELIVERY_FAILURE} from './coding-pathway-completion.js';
import {CODING_QA_FAILURE} from './coding-qa-failure.js';
import {readIndependentE2E} from './poteto-independent-e2e.js';
import {verifyWorkspaceWorkflow} from './workspace-candidate-workflow.js';

const criterion = '本次合并后由主线正式发布流程生成的同版本候选安装回执可读回，版本与本次发布一致。';

async function readMainApi(path) {
  const project = path.startsWith('commits/') ? '{sha,parents,commit:{tree:.commit.tree}}'
    : path.startsWith('compare/') ? '{status,merge_base_commit:{sha:.merge_base_commit.sha}}'
    : '{number,state,merged,merge_commit_sha,base:{repo:{full_name:.base.repo.full_name},ref:.base.ref,sha:.base.sha},head:{sha:.head.sha}}';
  const {stdout} = await promisify(execFile)('gh', ['api','--hostname','github.com','--method','GET',
    'repos/'+managed.WORKSPACE_REPO+'/'+path,'--jq',project],{timeout:15000});
  return JSON.parse(stdout);
}

async function readInstalled(db, merge) {
  const {readWorkspaceObservations} = await import('./workspace-candidate-observations.js');
  return readWorkspaceObservations(db ?? (await import('../db.js')).default, merge);
}

export async function verifyWorkspaceInstallation(task, pr, {
  db, getMain = readMainApi, readObservations = readInstalled, verifyWorkflow = verifyWorkspaceWorkflow,
} = {}) {
  const {qa_stage_seal: seal, coding_pathway_stage_verification: stage,
    coding_pathway_verification: full} = task.result;
  const {repo, base, head, pr: number} = seal;
  const frozen = {...task, result:{...task.result, coding_pathway_verification:undefined}};
  // 初始建单基线可能早于最后一次同步。用签章基线验签，并由 GitHub 校验合并父提交。
  if (task.task_type !== 'dev' || task.executor_kind !== 'headed-session' || !task.claimed_by
      || task.payload?.work_kind !== 'coding_mutation' || task.payload.repo !== 'zenithjoy-workspace'
      || repo !== managed.WORKSPACE_REPO || pr.url !== 'https://github.com/' + repo + '/pull/' + number
      || task.result[CODING_QA_FAILURE] || task.result[WORKSPACE_DELIVERY_FAILURE]
      || !hasCompleteCodingPathwayEvidence(task) || !codingPathwayCandidateVerification(frozen)
      || stage.pending_criteria.length !== 1
      || !isDeepStrictEqual(full.evidence.filter(item => item.criterion !== stage.pending_criteria[0]), stage.evidence)) {
    throw Error('workspace_candidate_receipt_required');
  }
  const proof = readIndependentE2E(task, {repo, base, head, pr:number},
    process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY, stage.pending_criteria);
  if (!proof || proof.stage_approval_sha256 !== seal.approval_sha256
      || !isDeepStrictEqual(proof.stage_approval_pending_criteria, seal.approved_criteria)
      || !isDeepStrictEqual(proof.pending_criteria, stage.pending_criteria)
      || !isDeepStrictEqual(proof.pending_criteria, [proof.mixed_plan?.criterion ?? criterion])) {
    throw Error('workspace_candidate_approval_required');
  }
  const merge = pr.mergeCommit.oid;
  if (proof.mixed_plan) {
    const observed = await readMainMerge({repo,base,head,pr:number}, getMain);
    if (!observed || observed.merge_sha !== merge) throw Error('workspace_main_readback_mismatch');
    return {merge_sha:merge, environment:'main', main_readback:observed, business_runtime_status:'not_evaluated'};
  }
  const observations = await readObservations(db, merge);
  const workflow = await verifyWorkflow({...pr, sealedBase:base}, observations);
  if (!isDeepStrictEqual(observations, await readObservations(db, merge))) {
    throw Error('workspace_candidate_observation_changed');
  }
  return {merge_sha:merge, environment:'staging:' + merge, workflow, hosts:observations.hosts,
    business_runtime_status:'not_evaluated'};
}
