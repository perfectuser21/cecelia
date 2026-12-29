import { directorCompletion } from './director-delivery.js';
import {verifyWorkspaceInstallation} from './workspace-candidate-completion.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { prOnlyReceipt, requiresDirectorRead, shippingTerminalIdentityMatches, usesShippingEvidence } from './shipping-evidence.js';
import { readNativeDelivery, readShippingEvidence, assessCodingCompletion, independentReview, requiresIndependentReview } from './coding-pathway-completion.js';
import { checkCodingDelivery, readOpenPrChecks, checksPass } from './coding-delivery-readback.js';
import { QA_STAGE_SEAL } from './poteto-independent-e2e.js';
import { verifyStageSuccessor as readVerifiedSuccessor } from './stage-production-closure.js';
import { canReadDeploymentSettlement } from './deploy-retention-runtime.js';
import {CODING_MUTATION_TASK_TYPES,RETIRED_DEVELOPMENT_TASK_TYPES} from './task-type-registry.js';
import {execFile} from 'node:child_process';
import {isDeepStrictEqual,promisify} from 'node:util';
const run=promisify(execFile);
const developmentTypes=new Set([...CODING_MUTATION_TASK_TYPES,...RETIRED_DEVELOPMENT_TASK_TYPES]);
const PR=/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/;
const SHA = /^[a-f0-9]{40}$/;
function refuse(code, url, reason = 'pr_identity_mismatch') {
  const error = Object.assign(Error(code), {code, reason});
  if (url) error.pr_url = url;
  throw error;
}
const unavailable = url => refuse('PR_MERGE_UNVERIFIED', url, 'pr_upstream_unavailable');
const pending = url => refuse('PR_MERGE_UNVERIFIED', url, 'pr_evidence_pending');

async function readProductionStageDeployment() {
  const response = await fetch('http://127.0.0.1:5221/api/brain/deploy/status', {
    redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw Error('stage_deployment_unavailable');
  return response.json();
}

async function requireStageDeployment(task, url, pr, readDeployment, verifySuccessor, workspace) {
  const { [QA_STAGE_SEAL]: seal, ship_candidate: candidate, independent_e2e: independent } = task.result;
  const { approved_criteria: approvedCriteria } = seal;
  const acceptance = task.result.coding_pathway_selection?.acceptance;
  const stagePending = task.result.coding_pathway_stage_verification?.pending_criteria;
  const mergedSha = pr.mergeCommit?.oid;
  if (seal.task_id !== task.id || seal.repo !== candidate?.repo
    || seal.pr_url !== url || seal.pr_url !== candidate.pr_url || seal.pr !== candidate.pr_number
    || seal.head !== candidate.head_sha || seal.head !== pr.headRefOid || !SHA.test(seal.base ?? '')
    || !seal.qa_run_id || seal.qa_run_id !== independent?.qa_run_id || !/^[a-f0-9]{64}$/.test(seal.approval_sha256 ?? '')
    || !Array.isArray(acceptance) || !Array.isArray(stagePending) || !Array.isArray(approvedCriteria)
    || !approvedCriteria.length || approvedCriteria.length >= acceptance.length
    || !isDeepStrictEqual(acceptance.filter(criterion => stagePending.includes(criterion) && approvedCriteria.includes(criterion)),approvedCriteria)
    || pr.baseRefName !== 'main' || pr.headRefName !== task.payload?.branch || pr.isCrossRepository !== false
    || !SHA.test(mergedSha ?? '')) refuse('PR_MERGE_UNVERIFIED', url);
  if (seal.repo === managedRepositories.WORKSPACE_REPO) {
    try { return await verifyWorkspaceInstallation(task, pr, workspace); }
    catch { pending(url); }
  }
  if (seal.repo !== 'perfectuser21/cecelia') refuse('PR_MERGE_UNVERIFIED', url);
  let deployment;
  try { deployment = await readDeployment(); } catch { unavailable(url); }
  const receipt = deployment?.settlement;
  const liveSha = deployment?.git_sha;
  if (!canReadDeploymentSettlement(deployment?.status) || deployment?.settled !== true || !SHA.test(liveSha ?? '')
    || receipt?.git_sha !== liveSha || receipt.outcome !== 'success' || receipt.business_readback?.status !== 'passed'
    || !Number.isFinite(Date.parse(receipt.confirmed_at)) || Date.parse(receipt.confirmed_at) < Date.parse(pr.mergedAt)) {
    pending(url);
  }
  if (liveSha !== mergedSha) {
    let preserved = false;
    try { preserved = await verifySuccessor(mergedSha, liveSha, { base: seal.base, mergedAt: pr.mergedAt, receipt }); } catch { unavailable(url); }
    if (preserved !== true) pending(url);
  }
  return { merge_sha: mergedSha, release_sha: liveSha, confirmed_at: receipt.confirmed_at };
}

const completionFields = 'url,state,mergedAt,headRefOid,baseRefName,headRefName,isCrossRepository,mergeCommit';
const readyFields = completionFields + ',baseRefOid,reviewDecision,autoMergeRequest,isDraft,mergeable,mergeStateStatus';
export async function readCompletionPr(url, timeout = 10000, fields = completionFields) {
  const {stdout}=await run('gh',['pr','view',url,'--json',fields],{timeout,maxBuffer:65536});
  return JSON.parse(stdout);
}

async function verifyOpenPr(task, url, readPr, readChecks, native) {
  const terminal = native ? {head_sha:native.head_sha,base_sha:native.base} : prOnlyReceipt(task, readShippingEvidence(task));
  if (!terminal || task.status !== 'in_progress' || task.pr_merged_at || task.result.ship_terminal
    || (task.payload.base_ref && task.payload.base_ref !== 'refs/heads/main')) refuse('PR_MERGE_UNVERIFIED',url);
  const ready = pr => pr?.url === url && pr.state === 'OPEN' && pr.mergedAt === null && pr.mergeCommit === null
    && pr.headRefOid === terminal.head_sha && pr.baseRefOid === terminal.base_sha && pr.baseRefName === 'main'
    && pr.headRefName === task.payload.branch && pr.isCrossRepository === false
    && pr.isDraft === false && pr.autoMergeRequest === null && pr.mergeable === 'MERGEABLE'
    && pr.mergeStateStatus === 'CLEAN' && ['', 'APPROVED'].includes(pr.reviewDecision);
  // GitHub 的检查结果按 PR 查询，前后都要绑定同一对提交。
  const read = () => readPr(url, 10000, readyFields).catch(() => unavailable(url));
  if (!ready(await read())) pending(url);
  const checks = await readChecks(url).catch(() => unavailable(url));
  if (!checksPass(checks) || !ready(await read())) pending(url);
  return {url, headSha:terminal.head_sha, ...(!native && {stageResult:{ship_terminal:terminal}})};
}

// 显式PR字段表示交付；开发任务也消费嵌套交付线索。评审/研究的嵌套PR只作引用。
// 合并事实仅采信既有数据库记录或GitHub精确URL的MERGED读回。
export async function verifyTaskCompletionPr(task, request={}, { readStageDeployment = readProductionStageDeployment,
  verifyStageSuccessor = readVerifiedSuccessor, verifyDelivery = checkCodingDelivery, verifyDirector, workspace, durablePostMerge = false, readPr = readCompletionPr, readChecks = readOpenPrChecks }={}) {
  const shipping = usesShippingEvidence(task.result);
  const native = readNativeDelivery(task);
  const prOnly = task.payload?.delivery_scope === 'pr_only';
  if (prOnly && ((!shipping && !native) || Object.hasOwn(request.result ?? {}, 'ship_terminal'))) refuse('PR_MERGE_UNVERIFIED');
  const delivery = shipping || developmentTypes.has(task.task_type) || task.payload?.work_kind === 'coding_mutation';
  const verification = native ?? (shipping ? task.result.ship_candidate : delivery ? task.result?.coding_pathway_verification : null);
  const expectedHead=verification?.head_sha;
  const expectedUrl=verification?.pr_url;
  if ((shipping || expectedHead != null) && (typeof expectedHead!=='string' || !/^[a-f0-9]{40}$/.test(expectedHead)
    || typeof expectedUrl!=='string' || !PR.test(expectedUrl))) refuse('PR_MERGE_UNVERIFIED');
  const reported=[task.pr_url,request.pr_url,...(delivery?[task.payload?.pr_url,task.result?.pr_url,request.result?.pr_url,expectedUrl]:[])]
    .filter(value=>value!=null && value!=='');
  const stageSeal = delivery && !shipping ? task.result?.[QA_STAGE_SEAL] : null;
  if (delivery && !shipping && !stageSeal && task.result?.ship_candidate?.repo === managedRepositories.WORKSPACE_REPO
      && task.task_type === 'dev' && task.executor_kind === 'headed-session'
      && task.result.coding_pathway_stage_verification?.pending_criteria?.length) pending(expectedUrl);
  if (requiresDirectorRead(task) && !expectedHead) refuse('DIRECTOR_PR_REQUIRED');
  if (!reported.length && (shipping || stageSeal)) refuse('PR_MERGE_UNVERIFIED');
  if(!reported.length)return null;
  if(reported.some(value=>typeof value!=='string'||!PR.test(value)))refuse('PR_MERGE_UNVERIFIED');
  const urls=[...new Set(reported)];
  if(urls.length!==1)refuse('PR_MERGE_UNVERIFIED');
  const url=urls[0];
  if (prOnly) return verifyOpenPr(task, url, readPr, readChecks, native);
  const toonflow = managedRepositories.hasToonflowCodingScope(task.payload?.map_scope);
  const { TOONFLOW } = managedRepositories;
  const registered = managedRepositories.isRegisteredCodingTask(task);
  const requireIndependent = delivery && requiresIndependentReview(task);
  if (toonflow && (!managedRepositories.matchesToonflowCodingPayload(task.payload)
    || !url.startsWith(`https://github.com/${TOONFLOW.repo}/pull/`) || expectedHead == null)) refuse('PR_MERGE_UNVERIFIED');
  if(!url.startsWith('https://github.com/perfectuser21/cecelia/pull/') && !requireIndependent && !stageSeal && expectedHead==null && task.pr_url===url && task.pr_merged_at && Number.isFinite(Date.parse(task.pr_merged_at)))return {url,mergedAt:task.pr_merged_at};
  let pr;
  try { pr = await readPr(url); } catch { unavailable(url); }
  if (!pr?.url || !['OPEN','CLOSED','MERGED'].includes(pr.state)) unavailable(url);
  if (pr.url !== url) refuse('PR_MERGE_UNVERIFIED',url);
  if ((registered || toonflow) && (!pr.baseRefName || !pr.headRefName || typeof pr.isCrossRepository !== 'boolean')) unavailable(url);
  if (expectedHead != null && !SHA.test(pr.headRefOid ?? '')) unavailable(url);
  if (expectedHead != null && pr.headRefOid !== expectedHead) refuse('PR_MERGE_UNVERIFIED',url);
  if (registered && (pr.baseRefName !== task.payload.base_ref.slice(11) || pr.headRefName !== task.payload.branch
    || pr.isCrossRepository !== false)) refuse('PR_MERGE_UNVERIFIED');
  if (toonflow && (pr.baseRefName !== TOONFLOW.branch || pr.headRefName !== task.payload.branch
    || pr.isCrossRepository !== false)) refuse('PR_MERGE_UNVERIFIED');
  if (pr.state !== 'MERGED') refuse('PR_NOT_MERGED',url,'pr_not_merged');
  if (!pr.mergedAt || !Number.isFinite(Date.parse(pr.mergedAt))) unavailable(url);
  if (requireIndependent || shipping || native) {
    const terminal = Object.hasOwn(request.result ?? {}, 'ship_terminal')
      ? request.result.ship_terminal : task.result?.ship_terminal;
    let assessment;
    if (shipping) {
      if (!terminal) pending(url);
      if (!SHA.test(pr.mergeCommit?.oid ?? '')) unavailable(url);
      if (terminal.merge_sha !== pr.mergeCommit.oid || !shippingTerminalIdentityMatches(task.result, terminal)) refuse('PR_MERGE_UNVERIFIED',url);
      assessment = assessCodingCompletion(task, 'completed', { terminal, durablePostMerge });
      if (assessment?.code === 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED') throw Object.assign(Error(assessment.error), assessment);
      if (!assessment?.base) pending(url);
    } else if (!native && (!expectedHead || !independentReview(task))) pending(url);
    const delivered = await verifyDelivery(task, pr, undefined, native?.base ?? assessment?.base).catch(() => 'pr_upstream_unavailable');
    if (delivered === 'pr_upstream_unavailable') unavailable(url);
    if (delivered === 'pr_identity_mismatch') refuse('PR_MERGE_UNVERIFIED', url);
    if (delivered !== true) pending(url);
  }
  const stageDeployment = stageSeal
    ? await requireStageDeployment(task, url, pr, readStageDeployment, verifyStageSuccessor, workspace)
    : null;
  const director = delivery ? await directorCompletion(task, pr, request.result, verifyDirector, { db: workspace?.db }) : null;
  return {url,mergedAt:pr.mergedAt,...(director && {stageResult:director}),...(expectedHead==null?{}:{headSha:pr.headRefOid}),
    ...(stageDeployment && { stageDeployment, stageResult: { [QA_STAGE_SEAL]: { ...stageSeal,
      deployment: stageDeployment } } })};
}
