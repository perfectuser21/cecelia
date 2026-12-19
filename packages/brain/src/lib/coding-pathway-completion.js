import { toonflowPreparationMutationError } from './toonflow-preparation.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CODING_MUTATION_TASK_TYPES } from './task-type-registry.js';
import { RELAY_TERMINAL_STATUSES } from './task-status-transitions.js';
import { CODING_QA_FAILURE } from './coding-qa-failure.js';
import { QA_STAGE_SEAL } from './poteto-independent-e2e.js';
import { investigationRevision } from './coding-investigation-contract.js';
import { isPotetoPlaybook } from './poteto-playbooks.js';

const revision = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const play = /^[a-z][a-z0-9-]{0,63}$/;
const hasText = value => typeof value === 'string' && Boolean(value.trim());

const nonblank = value => `jsonb_typeof(${value}) = 'string' AND (${value} #>> '{}') ~ '[^[:space:]]'`;

function arrayElements(column) {
  return `jsonb_array_elements(CASE WHEN jsonb_typeof(${column}) = 'array' THEN ${column} ELSE '[]'::jsonb END)`;
}

function arrayEvery(column, test) {
  return `CASE WHEN jsonb_typeof(${column}) = 'array' THEN jsonb_array_length(${column}) > 0
    AND NOT EXISTS (SELECT 1 FROM ${arrayElements(column)} AS item(value)
      WHERE (${test}) IS DISTINCT FROM TRUE) ELSE FALSE END`;
}

const selectionKey = 'coding_pathway_selection';
const verificationKey = 'coding_pathway_verification';
const stageKey = 'coding_pathway_stage_verification';
export const MANAGED_CI_RECOVERY_RESULT_KEY = 'managed_ci_recovery';

export const REGISTERED_QA_SEAL = 'registered_coding_qa_verified';
export const WORKSPACE_POST_MERGE_RECEIPT = 'workspace_post_merge_verification';
export const WORKSPACE_DELIVERY_RECEIPT = 'workspace_protected_delivery';
export const WORKSPACE_DELIVERY_FAILURE = 'workspace_protected_delivery_failure';

export const TOONFLOW_QA_SEAL = 'toonflow_coding_qa_verified';
export const TOONFLOW_POST_MERGE_RECEIPT = 'toonflow_post_merge_verification';
export const TOONFLOW_POST_MERGE_FAILURE = 'toonflow_post_merge_qa_failure';
export const TOONFLOW_POST_MERGE_RETRY = 'toonflow_post_merge_qa_retry';
export const TOONFLOW_POST_MERGE_RELAY = 'toonflow_post_merge_relay';

export function managedCiRecoveryMutationError(result) {
  if (result != null && Object.hasOwn(result, QA_STAGE_SEAL)) {
    return { code: 'CODING_QA_STAGE_RESERVED', error: '独立阶段和生产核验由受保护入口写入' };
  }
  if (result != null && Object.hasOwn(result, REGISTERED_QA_SEAL)) {
    return {code:'REGISTERED_CODING_QA_RESERVED',error:'登记仓库的独立验收回执由受保护合并服务写入'};
  }
  if (result != null && Object.hasOwn(result, CODING_QA_FAILURE)) {
    return { code: 'CODING_QA_FAILURE_RESULT_RESERVED', error: '独立验收执行失败回执由受保护验收服务写入' };
  }
  if (result != null && Object.hasOwn(result, 'coding_pathway_shipping_request')) {
    return { code: 'CODING_SHIPPING_REQUEST_RESULT_RESERVED', error: '合并请求记录由受保护工作机服务写入' };
  }
  if (result != null && [TOONFLOW_QA_SEAL, TOONFLOW_POST_MERGE_RECEIPT, TOONFLOW_POST_MERGE_FAILURE, TOONFLOW_POST_MERGE_RETRY, TOONFLOW_POST_MERGE_RELAY]
    .some(key => Object.hasOwn(result, key))) {
    return { code: 'TOONFLOW_CODING_QA_RESERVED', error: 'Toonflow 独立验签记录由合并准入服务写入' };
  }
  if (result != null && [WORKSPACE_POST_MERGE_RECEIPT, WORKSPACE_DELIVERY_RECEIPT, WORKSPACE_DELIVERY_FAILURE]
    .some(key => Object.hasOwn(result, key))) {
    return { code: 'WORKSPACE_PROTECTED_DELIVERY_RESULT_RESERVED', error: 'Workspace 原运行合并与后置验收由受保护入口写入' };
  }
  if (result != null && Object.hasOwn(result, MANAGED_CI_RECOVERY_RESULT_KEY)) {
    return { code: 'MANAGED_CI_RECOVERY_RESULT_RESERVED', error: '续跑记录由受管 CI 恢复入口写入' };
  }
  return null;
}

const acceptance = "selection.code->'acceptance'";
const evidence = "verification->'evidence'";
const artifacts = "selection.candidate->'evidence'";
const actorSql = `(CASE WHEN selection.code ? 'actor' THEN selection.code->'actor' ELSE selection.code#>'{executor,actor}' END)`;
const actorTextSql = `(${actorSql} #>> '{}')`;
const selectionSql = `jsonb_typeof(selection.code->'playbook') = 'string'
  AND (selection.code->>'playbook') ~ '${play.source}'
  AND jsonb_typeof(selection.code->'source_revision') = 'string'
  AND (selection.code->>'source_revision') ~ '${revision.source}'
  AND ${nonblank("selection.code->'intent'")}
  AND ${nonblank(actorSql)}
  AND (NOT (selection.code ? 'executor') OR (jsonb_typeof(selection.code->'executor') = 'object' AND selection.code#>'{executor,actor}' = ${actorSql}))
  AND (tasks.claimed_by IS NULL OR tasks.claimed_by = ${actorTextSql})
  AND (NOT (selection.code ? 'executor') OR tasks.claimed_by = ${actorTextSql})
  AND ${arrayEvery(acceptance, nonblank('item.value'))}
  AND (NOT (selection.code ? 'DoD') OR selection.code->'DoD' = ${acceptance})
  AND NOT EXISTS (SELECT 1 FROM ${arrayElements(acceptance)} AS item(value)
    GROUP BY item.value HAVING count(*) > 1)`;
const verifiedEvidenceSql = `${nonblank("item.value->'ref'")}
  AND jsonb_typeof(item.value->'sha256') = 'string'
  AND (item.value->>'sha256') ~ '${digest.source}'`;
const candidateSql = `candidate->>'task_id' = tasks.id::text
  AND candidate->>'stage' = 'candidate'
  AND jsonb_typeof(verification->'head_sha') = 'string'
  AND (verification->>'head_sha') ~ '${revision.source}'
  AND verification->'head_sha' = candidate->'head_sha'
  AND ${nonblank("verification->'pr_url'")}
  AND verification->'pr_url' = candidate->'pr_url'
  AND ${nonblank("verification->'actor'")}
  AND verification->'actor' = candidate->'actor'
  AND ${arrayEvery(evidence, `EXISTS (SELECT 1 FROM ${arrayElements(artifacts)} AS artifact(value)
    WHERE artifact.value->'path' = item.value->'ref' AND jsonb_typeof(artifact.value->'sha256') = 'string'
      AND lower(artifact.value->>'sha256') = item.value->>'sha256')`)}`;
const verificationSql = `verification->>'task_id' = tasks.id::text
  AND (CASE WHEN candidate IS NOT NULL AND candidate <> 'null'::jsonb OR selection.code ? 'executor' THEN verification->'actor' = ${actorSql} ELSE TRUE END)
  AND verification->>'verdict' = 'pass'
  AND verification->'playbook' = selection.code->'playbook'
  AND verification->'source_revision' = selection.code->'source_revision'
  AND ${arrayEvery(evidence, verifiedEvidenceSql)}
  AND ${acceptance} = (SELECT jsonb_agg(item.value->'criterion' ORDER BY item.ordinal)
    FROM ${arrayElements(evidence)} WITH ORDINALITY AS item(value, ordinal))
  AND CASE WHEN NULLIF(candidate, 'null'::jsonb) IS NULL
    THEN NULLIF(stage_verification, 'null'::jsonb) IS NULL
    ELSE (${candidateSql}) END`;

export const CODING_PATHWAY_PR_HEAD_SQL = "result#>>'{coding_pathway_verification,head_sha}'";
export const CODING_PATHWAY_PR_URL_SQL = "result#>>'{coding_pathway_verification,pr_url}'";

export function codingPathwayPrMatchesSql(urlParameter = null, headParameter = null) {
  const noPr = `(${CODING_PATHWAY_PR_HEAD_SQL} IS NULL AND ${CODING_PATHWAY_PR_URL_SQL} IS NULL)`;
  if (urlParameter === null || headParameter === null) return noPr;
  return `(${noPr} OR COALESCE(${CODING_PATHWAY_PR_URL_SQL} = ${urlParameter}
    AND ${CODING_PATHWAY_PR_HEAD_SQL} = ${headParameter}, FALSE))`;
}

const toonflowScope = `'["${managedRepositories.TOONFLOW.scope}"]'::jsonb`;
const seal = `tasks.result->'${TOONFLOW_QA_SEAL}'`;
const registeredSeal = `tasks.result->'${REGISTERED_QA_SEAL}'`;
const registeredCompletionSql = `(tasks.payload->'registered_coding' IS DISTINCT FROM 'true'::jsonb OR COALESCE((${registeredSeal}->>'task_id'=tasks.id::text AND ${registeredSeal}->>'repo'=tasks.payload->>'base_repo'
  AND ${registeredSeal}->>'pr_url'=candidate->>'pr_url' AND ${registeredSeal}->>'base'=tasks.payload->>'base_sha'
  AND ${registeredSeal}->>'head'=candidate->>'head_sha' AND ${registeredSeal}->>'run_id'=tasks.payload->>'current_run_id'
  AND ${registeredSeal}->>'signature'=tasks.result#>>'{independent_e2e,signature}'),FALSE))`;
const toonflowCompletionSql = `(tasks.payload->'map_scope' IS DISTINCT FROM ${toonflowScope} OR COALESCE((
  ${seal}->>'task_id' = tasks.id::text
  AND ${seal}->>'repo' = tasks.payload->>'base_repo'
  AND ${seal}->>'pr_url' = candidate->>'pr_url'
  AND ${seal}->>'base' = tasks.payload->>'base_sha'
  AND ${seal}->>'head' = candidate->>'head_sha'
  AND ${seal}->>'run_id' = tasks.payload->>'current_run_id'
  AND ${seal}->>'signature' = tasks.result#>>'{independent_e2e,signature}'
), FALSE))`;

export const CODING_PATHWAY_COMPLETION_SQL = `(
  (task_type <> ALL (ARRAY[${CODING_MUTATION_TASK_TYPES.map(type => `'${type}'`).join(', ')}]::text[])
    AND payload->>'work_kind' IS DISTINCT FROM 'coding_mutation')
  OR EXISTS (
    SELECT 1 FROM (SELECT tasks.result->'${selectionKey}' AS code,
                          tasks.result->'${verificationKey}' AS verification,
                          tasks.result->'${stageKey}' AS stage_verification,
                          tasks.result->'ship_candidate' AS candidate) AS selection
    WHERE ${selectionSql} AND ${verificationSql} AND ${toonflowCompletionSql} AND ${registeredCompletionSql}
  )
)`;

export function codingPathwayTerminalGateSql(statusExpression, urlParameter = null, headParameter = null,
  { durablePostMerge = false } = {}) {
  const postMerge = durablePostMerge ? 'TRUE'
    : `(tasks.payload->'map_scope' IS DISTINCT FROM ${toonflowScope} OR NOT COALESCE(tasks.result ? '${TOONFLOW_POST_MERGE_RECEIPT}', false))`;
  return `(tasks.status = ${statusExpression} OR (${CODING_PATHWAY_COMPLETION_SQL}
    AND ${codingPathwayPrMatchesSql(urlParameter, headParameter)} AND ${postMerge}
    AND NOT COALESCE(tasks.result ? '${QA_STAGE_SEAL}', false)))`;
}

function selectionActor(selection) {
  if (!selection || typeof selection !== 'object') return null;
  const actor = Object.hasOwn(selection,'actor') ? selection.actor : selection.executor?.actor;
  if (!hasText(actor) || (Object.hasOwn(selection,'executor') && selection.executor?.actor !== actor)) return null;
  return actor;
}

function validSelection(selection) {
  return typeof selection?.playbook === 'string' && play.test(selection.playbook)
    && typeof selection.source_revision === 'string' && revision.test(selection.source_revision)
    && hasText(selection.intent) && Boolean(selectionActor(selection))
    && Array.isArray(selection.acceptance) && selection.acceptance.length > 0
    && selection.acceptance.every(hasText)
    && new Set(selection.acceptance).size === selection.acceptance.length
    && (!Object.hasOwn(selection,'DoD') || isDeepStrictEqual(selection.DoD,selection.acceptance));
}

function validEvidence(evidence) {
  return hasText(evidence?.ref)
    && typeof evidence.sha256 === 'string' && digest.test(evidence.sha256);
}

function matchesSelection(task, proof) {
  const selection = task.result?.[selectionKey];
  return validSelection(selection)
    && (task.claimed_by == null || task.claimed_by === selectionActor(selection))
    && (!Object.hasOwn(selection,'executor') || task.claimed_by === selectionActor(selection))
    && Boolean(task.id) && proof?.task_id === task.id
    && proof.playbook === selection.playbook && proof.source_revision === selection.source_revision;
}

function matchesCandidate(task, proof) {
  const candidate = task.result?.ship_candidate;
  return candidate?.task_id === task.id && candidate?.stage === 'candidate'
    && typeof proof.head_sha === 'string' && revision.test(proof.head_sha) && proof.head_sha === candidate.head_sha
    && hasText(proof.pr_url) && proof.pr_url === candidate.pr_url
    && hasText(proof.actor) && proof.actor === selectionActor(task.result?.[selectionKey]) && proof.actor === candidate.actor && Array.isArray(candidate.evidence);
}

function matchesArtifact(item, candidate) {
  return candidate.evidence.some(artifact => artifact?.path === item.ref
    && typeof artifact.sha256 === 'string' && artifact.sha256.toLowerCase() === item.sha256);
}

function coversFrozenAcceptance(task, proof) {
  const selection = task.result?.[selectionKey];
  return matchesSelection(task, proof) && proof.verdict === 'pass' && Array.isArray(proof.evidence)
    && proof.evidence.length === selection.acceptance.length
    && proof.evidence.every((item, index) => validEvidence(item) && item.criterion === selection.acceptance[index]);
}

function isEarlierCandidateHead(task, candidate, proof) {
  return proof?.task_id === task.id && proof.pr_url === candidate.pr_url && proof.actor === candidate.actor
    && typeof proof.head_sha === 'string' && revision.test(proof.head_sha) && proof.head_sha !== candidate.head_sha;
}

export function hasEarlierCodingPathwayVerification(task, candidate) {
  const proof = task.result?.[verificationKey];
  return isEarlierCandidateHead(task, candidate, proof) && coversFrozenAcceptance(task, proof);
}

function validFullVerification(task) {
  const { [verificationKey]: proof, [selectionKey]: selection, ship_candidate: candidate, [stageKey]: stage } = task.result ?? {};
  if (!coversFrozenAcceptance(task, proof)) return false;
  if (candidate == null) return stage == null && (!Object.hasOwn(selection,'executor') || proof.actor === selectionActor(selection));
  return matchesCandidate(task, proof) && proof.evidence.every(item => matchesArtifact(item, candidate));
}

export function hasCompleteCodingPathwayEvidence(task) {
  return validFullVerification(task);
}

function validStageVerification(task) {
  const { [stageKey]: proof, [selectionKey]: selection, ship_candidate: candidate } = task.result ?? {};
  if (!matchesSelection(task, proof) || !matchesCandidate(task, proof)
    || proof.stage !== 'candidate' || proof.verdict !== 'recorded'
    || (task.claimed_by != null && proof.actor !== task.claimed_by)
    || !Array.isArray(proof.evidence)) return false;

  const criteria = proof.evidence.map(item => item?.criterion);
  const recorded = new Set(criteria);
  const accepted = selection.acceptance.filter(criterion => recorded.has(criterion));
  const pending = selection.acceptance.filter(criterion => !recorded.has(criterion));
  return isDeepStrictEqual(criteria, accepted) && isDeepStrictEqual(proof.pending_criteria, pending)
    && proof.evidence.every(item => validEvidence(item) && posix.isAbsolute(item.ref) && matchesArtifact(item, candidate));
}

function preservesStageEvidence(previous, next) {
  const identity = ['task_id', 'actor', 'playbook', 'source_revision', 'pr_url'];
  if (!identity.every(key => previous[key] === next[key]) || !Array.isArray(previous.evidence)
    || next.evidence.length <= previous.evidence.length) return false;
  const evidence = new Map(next.evidence.map(item => [item.criterion, item]));
  return previous.evidence.every(item => isDeepStrictEqual(item, evidence.get(item?.criterion)));
}

export function codingPathwayCandidateVerification(task) {
  if (validFullVerification(task)) return task.result[verificationKey];
  const stage = task.result?.[stageKey];
  return validStageVerification(task) && stage.evidence.length > 0 ? stage : null;
}

export function codingPathwayCompletionError(task, status, { durablePostMerge = false } = {}) {
  if (!CODING_MUTATION_TASK_TYPES.includes(task.task_type)
    && task.payload?.work_kind !== 'coding_mutation') return null;

  const { [selectionKey]: selection, [verificationKey]: proof } = task.result ?? {};
  if (!validSelection(selection)) {
    return { code: 'CODING_PATHWAY_SELECTION_REQUIRED', error: '开发任务完成前须在原单登记 Poteto PLAY、版本和验收标准' };
  }
  if (!validFullVerification(task)) {
    return { code: 'CODING_PATHWAY_VERIFICATION_REQUIRED', error: '开发任务完成前须保存与原单及同一 PLAY 版本绑定的验收凭证' };
  }
  if (managedRepositories.isRegisteredCodingTask(task)) {
    const seal=task.result?.[REGISTERED_QA_SEAL], candidate=task.result?.ship_candidate;
    if (status !== 'completed' || !seal?.signature || seal.signature !== task.result?.independent_e2e?.signature
      || seal.task_id !== task.id || seal.repo !== task.payload.base_repo || seal.pr_url !== candidate?.pr_url
      || seal.base !== task.payload.base_sha || seal.head !== candidate?.head_sha || seal.run_id !== task.payload.current_run_id) {
      return {code:'REGISTERED_CODING_QA_REQUIRED',error:'本仓结单须有绑定同一基线、候选与运行的独立验收回执'};
    }
  }
  if (managedRepositories.hasToonflowCodingScope(task.payload?.map_scope)) {
    if (status === 'completed' && task.result?.[TOONFLOW_POST_MERGE_RECEIPT] && !durablePostMerge) {
      return { code: 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED', error: 'Toonflow 合并后由受保护结单写入原任务的待接棒凭证' };
    }
    const seal = task.result?.[TOONFLOW_QA_SEAL];
    const candidate = task.result?.ship_candidate;
    if (status !== 'completed' || !managedRepositories.matchesToonflowCodingPayload(task.payload)
      || !seal?.signature || seal.signature !== task.result?.independent_e2e?.signature
      || seal.task_id !== task.id || seal.repo !== task.payload.base_repo || seal.pr_url !== candidate?.pr_url
      || seal.base !== task.payload.base_sha || seal.head !== candidate?.head_sha
      || !seal.run_id || seal.run_id !== task.payload.current_run_id) {
      return { code: 'TOONFLOW_CODING_QA_REQUIRED', error: 'Toonflow 结单须有同一任务、运行、master 和候选的独立签名回执' };
    }
  }
  if (status === 'completed_no_pr' && (proof.pr_url != null || proof.head_sha != null)) {
    return { code: 'CODING_PATHWAY_COMPLETION_STATUS_REQUIRED', error: '验收凭证已绑定 PR，须确认该 PR 合并后按 completed 结单' };
  }
  return null;
}

export function codingPathwayMutationError(task, patch, status) {
  const preparationError = toonflowPreparationMutationError(task, patch, status);
  if (preparationError) return preparationError;
  if (!patch || !CODING_MUTATION_TASK_TYPES.includes(task.task_type)
    && task.payload?.work_kind !== 'coding_mutation') return null;

  if (managedRepositories.isRegisteredCodingTask(task) && Object.hasOwn(patch,'independent_e2e')) {
    return {code:'REGISTERED_CODING_QA_RESERVED',error:'登记仓库的独立签名由合并服务写入'};
  }
  if (managedRepositories.hasToonflowCodingScope(task.payload?.map_scope) && Object.hasOwn(patch, 'independent_e2e')) {
    return { code: 'TOONFLOW_CODING_QA_RESERVED', error: 'Toonflow 独立签名由合并准入服务写入' };
  }

  const old = task.result ?? {};
  if (Object.hasOwn(patch, QA_STAGE_SEAL) || (old[QA_STAGE_SEAL] && Object.hasOwn(patch, 'independent_e2e'))) {
    return { code: 'CODING_QA_STAGE_RESERVED', error: '独立验收和阶段回执由受保护签发服务写入' };
  }
  if (old[TOONFLOW_POST_MERGE_RELAY]?.state === 'pending'
    && ['handoff', 'ship_terminal'].some(key => Object.hasOwn(patch, key) && !isDeepStrictEqual(patch[key], old[key]))) {
    return { code: 'TOONFLOW_POST_MERGE_RELAY_PENDING', error: 'Toonflow 合并后正在交接已登记的原任务' };
  }
  const selection = old[selectionKey];
  if (Object.hasOwn(patch, selectionKey) && !isDeepStrictEqual(patch[selectionKey], selection)) {
    if (selection != null || task.status !== 'in_progress') {
      return { code: 'CODING_PATHWAY_SELECTION_IMMUTABLE', error: '原任务的 Poteto PLAY 和 DoD 已冻结' };
    }
    const firstSelection = patch[selectionKey];
    if (!validSelection(firstSelection) || firstSelection.source_revision !== investigationRevision
      || !isPotetoPlaybook(firstSelection.playbook)) {
      return { code: 'CODING_PATHWAY_SELECTION_REQUIRED', error: '须登记有效的 Poteto PLAY、版本和 DoD' };
    }
  }

  const touchesCandidate = Object.hasOwn(patch, 'ship_candidate');
  const touchesStage = Object.hasOwn(patch, stageKey);
  const touchesFull = Object.hasOwn(patch, verificationKey);
  const toonflowSeal = old[TOONFLOW_QA_SEAL];
  const sameToonflowHead = !touchesCandidate || patch.ship_candidate?.head_sha === toonflowSeal?.head;
  if (toonflowSeal && managedRepositories.hasToonflowCodingScope(task.payload?.map_scope) && sameToonflowHead
    && toonflowSeal.head === old.ship_candidate?.head_sha && old[stageKey]?.pending_criteria?.length > 0
    && [verificationKey, stageKey, 'ship_candidate'].some(key => Object.hasOwn(patch, key)
      && !isDeepStrictEqual(patch[key], old[key]))) {
    return { code: 'TOONFLOW_POST_MERGE_RESERVED', error: 'Toonflow 合并后验收须由受保护签名入口写入' };
  }
  if (!touchesStage && !touchesFull && !touchesCandidate) return null;

  if (status !== task.status && RELAY_TERMINAL_STATUSES.includes(status)
    && ['ship_candidate', stageKey, verificationKey].some(key => Object.hasOwn(patch, key) && !isDeepStrictEqual(old[key], patch[key]))) {
    return { code: 'CODING_PATHWAY_COMPLETION_RESULT_IMMUTABLE', error: '结单前须先独立写入并核对当前候选和验收凭证' };
  }

  const next = { ...old, ...patch };
  const updatedTask = { ...task, result: next };
  const candidate = next.ship_candidate;
  const stage = next[stageKey];
  const previousStage = old[stageKey];
  if (touchesStage || (touchesCandidate && previousStage != null)) {
    const changedStage = !isDeepStrictEqual(previousStage, stage);
    if (!selection || !validStageVerification(updatedTask)
      || (changedStage && task.status !== 'in_progress')
      || (changedStage && previousStage?.head_sha === stage.head_sha && !preservesStageEvidence(previousStage, stage))) {
      return { code: 'CODING_PATHWAY_STAGE_VERIFICATION_INVALID', error: '候选阶段验收须绑定已冻结的 DoD、当前交付候选与其证据' };
    }
  }

  const previousFull = old[verificationKey];
  if (!touchesFull && !(touchesCandidate && previousFull != null)) return null;
  // 换头后保留原完整凭证供追溯。结单和合并校验仍按当前候选核对。
  if (!touchesFull && validStageVerification(updatedTask) && isEarlierCandidateHead(task, candidate, previousFull)) {
    return null;
  }

  if (!selection || !candidate || !validFullVerification(updatedTask)
    || (task.status !== 'in_progress' && !isDeepStrictEqual(previousFull, next[verificationKey]))) {
    return { code: 'CODING_PATHWAY_VERIFICATION_INVALID', error: '验收须绑定已冻结的 DoD 与同一次交付候选' };
  }
  return null;
}
