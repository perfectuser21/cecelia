import { createHash } from 'node:crypto';
import { baselineReportError, requiresDirectorRead, hasReportLinks, deliveryMatches, historicalIndependentSql, preservesShippingEvidence, shippingAssessment, shippingSql, usesShippingEvidence } from './shipping-evidence.js';
import { nativeFollowUpSql, invalidToonflowFollowUp, readToonflowPreparation, toonflowPreparationMutationError } from './toonflow-preparation.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CODING_MUTATION_TASK_TYPES } from './task-type-registry.js';
import { RELAY_TERMINAL_STATUSES } from './task-status-transitions.js';
import { QA_STAGE_SEAL, readIndependentE2E } from './poteto-independent-e2e.js';
import { investigationRevision } from './coding-investigation-contract.js';
import { isPotetoPlaybook } from './poteto-playbooks.js';

const noChangeHash = value => createHash('sha256').update(value).digest('hex');
const revision = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const play = /^[a-z][a-z0-9-]{0,63}$/;
const hasText = value => typeof value === 'string' && Boolean(value.trim());

// Match String.prototype.trim() across PostgreSQL locales.
const trimWhitespaceSql = String.raw`U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'`;
const nonblank = value => `jsonb_typeof(${value}) = 'string' AND length(btrim(${value} #>> '{}', ${trimWhitespaceSql})) > 0`;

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
const selectionFields = [['playbook', 'play'], ['source_revision', 'upstream_sha'], ['acceptance', 'dod']];
const modernFields = selectionFields.map(([modern]) => modern);
const legacyFields = selectionFields.map(([, legacy]) => legacy);
const sqlFields = fields => `ARRAY[${fields.map(field => `'${field}'`).join(', ')}]`;
const [playbookSql, revisionSql, acceptance] = selectionFields.map(([modern, legacy]) =>
  `coalesce(selection.code->'${modern}', selection.code->'${legacy}')`);
const hasModernSql = `selection.code ?& ${sqlFields(modernFields)}`;
const hasLegacySql = `selection.code ?& ${sqlFields(legacyFields)}`;
const aliasesAgreeSql = selectionFields.map(([modern, legacy]) =>
  `selection.code->'${modern}' = selection.code->'${legacy}'`).join(' AND ');
const historicalBugFixTitle = 'Bug fix';
const originalExecutorKey = 'original_executor';
const originalExecutorConflicts = ['actor', 'executor', 'DoD', 'dod'];
const hasOriginalExecutorSql = `selection.code ? '${originalExecutorKey}'`;
const historicalTitleSql = `selection.code ?& ARRAY['DoD', 'executor', 'play']
  AND NOT (selection.code ?| ARRAY['upstream_sha', 'dod'])
  AND selection.code->>'play' = '${historicalBugFixTitle}' AND selection.code->>'playbook' = 'bug-fix'`;
const featureBaselineSql = `selection.code->>'play' = 'feature' AND selection.code->>'playbook' = 'feature'
  AND jsonb_typeof(selection.code->'upstream_sha') = 'string'
  AND (selection.code->>'upstream_sha') ~ '${revision.source}'`;
const historicalFeatureSql = `selection.code ?& ARRAY['DoD', 'actor', 'executor', 'play', 'upstream_sha']
  AND NOT (selection.code ? 'dod') AND ${featureBaselineSql}`;
const historicalOriginalExecutorSql = `${hasModernSql}
  AND NOT (selection.code ?| ${sqlFields(originalExecutorConflicts)})
  AND ${featureBaselineSql}
  AND jsonb_typeof(selection.code->'playbook_sha256') = 'string'
  AND (selection.code->>'playbook_sha256') ~ '${digest.source}'`;
const MANAGED_CI_RECOVERY_RESULT_KEY = 'managed_ci_recovery';

const REGISTERED_QA_SEAL = 'registered_coding_qa_verified';
export const WORKSPACE_POST_MERGE_RECEIPT = 'workspace_post_merge_verification';
export const WORKSPACE_DELIVERY_RECEIPT = 'workspace_protected_delivery';
export const WORKSPACE_DELIVERY_FAILURE = 'workspace_protected_delivery_failure';

const TOONFLOW_QA_SEAL = 'toonflow_coding_qa_verified';
export const TOONFLOW_POST_MERGE_RECEIPT = 'toonflow_post_merge_verification';
export const TOONFLOW_POST_MERGE_FAILURE = 'toonflow_post_merge_qa_failure';
export const TOONFLOW_POST_MERGE_RETRY = 'toonflow_post_merge_qa_retry';
export const TOONFLOW_POST_MERGE_RELAY = 'toonflow_post_merge_relay';
export function managedCiRecoveryMutationError(result) {
  if (result != null && Object.hasOwn(result, 'verified_merge_reconciliation')) return { code:'VERIFIED_MERGE_RESERVED', error:'仅可由受保护入口复核' };
  if (result != null && Object.hasOwn(result, 'director_delivery')) return { code:'DIRECTOR_DELIVERY_RESERVED', error:'仅可由 Brain 核验交付' };
  if (result != null && Object.hasOwn(result, 'coding_no_change_verification')) {
    return { code: 'CODING_NO_CHANGE_EVIDENCE_RESERVED', error: '无改动验收回执仅可由受保护验收入口写入' };
  }
  if (result != null && Object.hasOwn(result, 'independent_e2e')) {
    return { code: 'CODING_INDEPENDENT_EVIDENCE_RESERVED', error: '独立评审与双版证据仅可由受保护入口写入' };
  }
  if (result != null && Object.hasOwn(result, QA_STAGE_SEAL)) {
    return { code: 'CODING_QA_STAGE_RESERVED', error: '独立阶段和生产核验由受保护入口写入' };
  }
  if (result != null && Object.hasOwn(result, REGISTERED_QA_SEAL)) {
    return {code:'REGISTERED_CODING_QA_RESERVED',error:'登记仓库的独立验收回执由受保护合并服务写入'};
  }
  if (result != null && Object.hasOwn(result, 'coding_pathway_qa_failure')) {
    return { code: 'CODING_QA_FAILURE_RESULT_RESERVED', error: '独立验收执行失败回执由受保护验收服务写入' };
  }
  if (result != null && Object.hasOwn(result, 'coding_pathway_shipping_request')) {
    return { code: 'CODING_SHIPPING_REQUEST_RESULT_RESERVED', error: '合并请求记录由受保护工作机服务写入' };
  }
  if (result != null && [TOONFLOW_QA_SEAL, TOONFLOW_POST_MERGE_RECEIPT, TOONFLOW_POST_MERGE_FAILURE, TOONFLOW_POST_MERGE_RETRY, TOONFLOW_POST_MERGE_RELAY]
    .some(key => Object.hasOwn(result, key))) {
    return { code: 'TOONFLOW_CODING_QA_RESERVED', error: 'Toonflow 历史记录与合并交接由受保护入口维护' };
  }
  if (result != null && [WORKSPACE_POST_MERGE_RECEIPT, WORKSPACE_DELIVERY_RECEIPT, WORKSPACE_DELIVERY_FAILURE]
    .some(key => Object.hasOwn(result, key))) {
    return { code: 'WORKSPACE_PROTECTED_DELIVERY_RESULT_RESERVED', error: 'Workspace 原运行合并与后置验收由受保护入口写入' };
  }
  if (result != null && Object.hasOwn(result, MANAGED_CI_RECOVERY_RESULT_KEY)) {
    return { code: 'MANAGED_CI_RECOVERY_RESULT_RESERVED', error: '历史续跑记录不可覆盖' };
  }
  return null;
}

const evidence = "verification->'evidence'";
const artifacts = "selection.candidate->'evidence'";
const actorSql = `(CASE WHEN ${hasOriginalExecutorSql} THEN selection.code->'${originalExecutorKey}'
  WHEN selection.code ? 'actor' THEN selection.code->'actor' ELSE selection.code#>'{executor,actor}' END)`;
const actorTextSql = `(${actorSql} #>> '{}')`;
const selectionSql = `jsonb_typeof(selection.code) = 'object'
  AND (CASE WHEN ${hasOriginalExecutorSql} THEN (${historicalOriginalExecutorSql})
    ELSE ((${hasModernSql} AND NOT (selection.code ?| ${sqlFields(legacyFields)}))
      OR (${hasLegacySql} AND NOT (selection.code ?| ${sqlFields(modernFields)}))
      OR (${hasModernSql} AND ${hasLegacySql} AND ${aliasesAgreeSql})
      OR (${hasModernSql} AND (${historicalTitleSql} OR ${historicalFeatureSql}))) END)
  AND jsonb_typeof(${playbookSql}) = 'string'
  AND (${playbookSql} #>> '{}') ~ '${play.source}'
  AND jsonb_typeof(${revisionSql}) = 'string'
  AND (${revisionSql} #>> '{}') ~ '${revision.source}'
  AND ${nonblank("selection.code->'intent'")}
  AND ${nonblank(actorSql)}
  AND (NOT (selection.code ? 'executor') OR (jsonb_typeof(selection.code->'executor') = 'object' AND selection.code#>'{executor,actor}' = ${actorSql}))
  AND (tasks.claimed_by = ${actorTextSql}
    OR (tasks.claimed_by IS NULL AND NOT (selection.code ? 'executor' OR ${hasOriginalExecutorSql})))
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
  AND (CASE WHEN candidate IS NOT NULL AND candidate <> 'null'::jsonb OR selection.code ? 'executor' OR ${hasOriginalExecutorSql}
    THEN verification->'actor' = ${actorSql} ELSE TRUE END)
  AND verification->>'verdict' = 'pass'
  AND verification->'playbook' = ${playbookSql}
  AND verification->'source_revision' = ${revisionSql}
  AND ${arrayEvery(evidence, verifiedEvidenceSql)}
  AND ${acceptance} = (SELECT jsonb_agg(item.value->'criterion' ORDER BY item.ordinal)
    FROM ${arrayElements(evidence)} WITH ORDINALITY AS item(value, ordinal))
  AND CASE WHEN NULLIF(candidate, 'null'::jsonb) IS NULL
    THEN NULLIF(stage_verification, 'null'::jsonb) IS NULL
    ELSE (${candidateSql}) END`;

export const CODING_PATHWAY_PR_HEAD_SQL = "(CASE WHEN result->'ship_candidate' ? 'dod_evidence' THEN result#>>'{ship_candidate,head_sha}' ELSE result#>>'{coding_pathway_verification,head_sha}' END)";
export const CODING_PATHWAY_PR_URL_SQL = "(CASE WHEN result->'ship_candidate' ? 'dod_evidence' THEN result#>>'{ship_candidate,pr_url}' ELSE result#>>'{coding_pathway_verification,pr_url}' END)";
export function codingPathwayPrMatchesSql(urlParameter = null, headParameter = null) {
  const noPr = `(tasks.payload->>'director_request' IS DISTINCT FROM 'true' AND tasks.payload->>'director_read_policy' IS NULL AND ${CODING_PATHWAY_PR_HEAD_SQL} IS NULL AND ${CODING_PATHWAY_PR_URL_SQL} IS NULL)`;
  if (urlParameter === null || headParameter === null) return noPr;
  return `(${noPr} OR COALESCE(${CODING_PATHWAY_PR_URL_SQL} = ${urlParameter}
    AND ${CODING_PATHWAY_PR_HEAD_SQL} = ${headParameter}, FALSE))`;
}

const toonflowScope = `'["${managedRepositories.TOONFLOW.scope}"]'::jsonb`;
const independentSql = historicalIndependentSql({toonflowScope, nonblank, revision, digest, acceptance, arrayElements, arrayEvery});

const completionSql = (terminal = "tasks.result->'ship_terminal'", releasedEpoch) => `(
  (task_type <> ALL (ARRAY[${CODING_MUTATION_TASK_TYPES.map(type => `'${type}'`).join(', ')}]::text[])
    AND payload->>'work_kind' IS DISTINCT FROM 'coding_mutation')
  OR EXISTS (
    SELECT 1 FROM (SELECT tasks.result->'${selectionKey}' AS code,
                          tasks.result->'${verificationKey}' AS verification,
                          tasks.result->'${stageKey}' AS stage_verification,
                          tasks.result->'ship_candidate' AS candidate, tasks.result->'independent_e2e' AS qa, ${terminal} AS terminal) AS selection
    WHERE ${selectionSql} AND CASE WHEN candidate ? 'dod_evidence'
      THEN ${shippingSql({releasedEpoch, acceptance, actorSql, arrayElements, arrayEvery, nonblank, trimWhitespaceSql})}
      ELSE ${verificationSql} AND ${independentSql} END
  )
)`;

export const CODING_PATHWAY_COMPLETION_SQL = completionSql();
export function codingPathwayTerminalGateSql(statusExpression, urlParameter = null, headParameter = null,
  { durablePostMerge = false, terminal, releasedEpoch } = {}) {
  const postMerge = durablePostMerge ? 'TRUE'
    : `(tasks.payload->'map_scope' IS DISTINCT FROM ${toonflowScope} OR NOT COALESCE(tasks.result ? '${TOONFLOW_POST_MERGE_RECEIPT}' OR ${nativeFollowUpSql}, false))`;
  return `(tasks.status = ${statusExpression} OR (${completionSql(terminal, releasedEpoch)}
    AND ${codingPathwayPrMatchesSql(urlParameter, headParameter)} AND ${postMerge}
    AND (tasks.result->'ship_candidate' ? 'dod_evidence' OR NOT COALESCE(tasks.result ? '${QA_STAGE_SEAL}', false))))`;
}
function selectionActor(selection) {
  const actor = Object.hasOwn(selection, 'actor') ? selection.actor : selection.executor?.actor;
  if (!hasText(actor) || (Object.hasOwn(selection, 'executor')
    && (Array.isArray(selection.executor) || selection.executor?.actor !== actor))) return null;
  return actor;
}
export function readCodingSelection(selection, { allowLegacy = true } = {}) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return null;
  const usesOriginalExecutor = Object.hasOwn(selection, originalExecutorKey);
  const modern = modernFields.filter(field => Object.hasOwn(selection, field)).length;
  const legacy = legacyFields.filter(field => Object.hasOwn(selection, field)).length;
  const completeModern = modern === modernFields.length;
  const completeLegacy = legacy === legacyFields.length;
  const matchingAliases = completeModern && completeLegacy
    && selectionFields.every(([key, alias]) => isDeepStrictEqual(selection[key], selection[alias]));
  const historicalTitle = completeModern && legacy === 1 && selection.play === historicalBugFixTitle
    && selection.playbook === 'bug-fix' && Object.hasOwn(selection, 'DoD') && Object.hasOwn(selection, 'executor');
  const featureBaseline = completeModern && legacy === 2
    && Object.hasOwn(selection, 'play') && Object.hasOwn(selection, 'upstream_sha')
    && selection.play === 'feature' && selection.playbook === 'feature'
    && typeof selection.upstream_sha === 'string' && revision.test(selection.upstream_sha);
  const historicalFeature = featureBaseline
    && Object.hasOwn(selection, 'actor') && Object.hasOwn(selection, 'executor') && Object.hasOwn(selection, 'DoD');
  const historicalOriginalExecutor = featureBaseline
    && !originalExecutorConflicts.some(field => Object.hasOwn(selection, field))
    && typeof selection.playbook_sha256 === 'string' && digest.test(selection.playbook_sha256);
  if (!allowLegacy && (legacy || usesOriginalExecutor)) return null;
  if (usesOriginalExecutor ? !historicalOriginalExecutor
    : !(completeModern && (!legacy || matchingAliases || historicalTitle || historicalFeature)
      || completeLegacy && !modern)) return null;
  const [playbook, source_revision, acceptance] = selectionFields.map(([key, alias]) => selection[modern ? key : alias]);
  const { intent } = selection;
  const actor = usesOriginalExecutor ? selection[originalExecutorKey] : selectionActor(selection);
  if (typeof playbook !== 'string' || !play.test(playbook)
    || typeof source_revision !== 'string' || !revision.test(source_revision)
    || !hasText(intent) || !hasText(actor)
    || !Array.isArray(acceptance) || !acceptance.length || !acceptance.every(hasText)
    || new Set(acceptance).size !== acceptance.length
    || (Object.hasOwn(selection, 'DoD') && !isDeepStrictEqual(selection.DoD, acceptance))) return null;
  return { playbook, source_revision, acceptance: [...acceptance], intent, actor };
}

export function readTaskCodingSelection(task, { allowReleasedClaim = false } = {}) {
  const frozen = task.result?.[selectionKey];
  const selection = readCodingSelection(frozen);
  if (!selection || !Object.hasOwn(frozen, originalExecutorKey) || task.claimed_by === selection.actor) return selection;
  return allowReleasedClaim && task.claimed_by == null && RELAY_TERMINAL_STATUSES.includes(task.status) ? selection : null;
}
function validEvidence(evidence) {
  return hasText(evidence?.ref)
    && typeof evidence.sha256 === 'string' && digest.test(evidence.sha256);
}

function matchesSelection(task, proof, selection, readback = false) {
  return selection
    && (task.claimed_by == null || task.claimed_by === selection.actor)
    && (readback || !Object.hasOwn(task.result[selectionKey], 'executor') || task.claimed_by === selection.actor)
    && Boolean(task.id) && proof?.task_id === task.id
    && proof.playbook === selection.playbook && proof.source_revision === selection.source_revision;
}

function matchesCandidate(task, proof, actor) {
  const candidate = task.result?.ship_candidate;
  return candidate?.task_id === task.id && candidate?.stage === 'candidate'
    && typeof proof.head_sha === 'string' && revision.test(proof.head_sha) && proof.head_sha === candidate.head_sha
    && hasText(proof.pr_url) && proof.pr_url === candidate.pr_url
    && hasText(proof.actor) && proof.actor === actor && proof.actor === candidate.actor && Array.isArray(candidate.evidence);
}

function matchesArtifact(item, candidate) {
  return candidate.evidence.some(artifact => artifact?.path === item.ref
    && typeof artifact.sha256 === 'string' && artifact.sha256.toLowerCase() === item.sha256);
}

function coversFrozenAcceptance(task, proof) {
  const selection = readTaskCodingSelection(task);
  return matchesSelection(task, proof, selection) && proof.verdict === 'pass' && Array.isArray(proof.evidence)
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

function validFullVerification(task, selection = readTaskCodingSelection(task), readback = false) {
  const { [verificationKey]: proof, [selectionKey]: frozen, ship_candidate: candidate, [stageKey]: stage } = task.result ?? {};
  if (!matchesSelection(task, proof, selection, readback) || proof.verdict !== 'pass' || !Array.isArray(proof.evidence)
    || proof.evidence.length !== selection.acceptance.length
    || !proof.evidence.every((item, index) => validEvidence(item) && item.criterion === selection.acceptance[index])) return false;
  if (candidate == null) {
    const verifyActor = Object.hasOwn(frozen, 'executor') || Object.hasOwn(frozen, originalExecutorKey)
      || (readback && Object.hasOwn(proof, 'actor'));
    return stage == null && (!verifyActor || proof.actor === selection.actor);
  }
  return matchesCandidate(task, proof, selection.actor) && proof.evidence.every(item => matchesArtifact(item, candidate));
}

export function hasCompleteCodingPathwayEvidence(task) {
  if (usesShippingEvidence(task.result)) return readShippingEvidence(task)?.pending_criteria.length === 0;
  return validFullVerification(task);
}

function validStageVerification(task, selection = readTaskCodingSelection(task)) {
  const { [stageKey]: proof, ship_candidate: candidate } = task.result ?? {};
  if (!matchesSelection(task, proof, selection) || !matchesCandidate(task, proof, selection.actor)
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
  const selection = readTaskCodingSelection(task);
  if (validFullVerification(task, selection)) return task.result[verificationKey];
  const stage = task.result?.[stageKey];
  return validStageVerification(task, selection) && stage.evidence.length > 0 ? stage : null;
}

export function codingPathwayCompletionError(task, status, { durablePostMerge = false, terminal } = {}) {
  if (!usesShippingEvidence(task.result) && !CODING_MUTATION_TASK_TYPES.includes(task.task_type) && task.payload?.work_kind !== 'coding_mutation') return null;
  const assessment = assessCodingCompletion(task, status, { durablePostMerge, terminal });
  return assessment?.code ? assessment : null;
}
export function codingPathwayReadbackTerminalStatus(task, taskId) {
  if (!taskId || task?.id !== taskId) return null;
  const { status } = task;
  const noChange = task.result?.coding_no_change_verification;
  if (status === 'completed' && noChange?.schema_version === 'pstack-no-change-verified/v1') {
    const p = task.payload ?? {}, raw = noChange.report;
    const selection=readCodingSelection(task.result?.coding_pathway_selection);
    let report;
    try { report = JSON.parse(raw); } catch { return null; }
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
      || !report.applicable_checks.every(check=>check?.result==='PASS')) return null;
    return status;
  }
  if (!RELAY_TERMINAL_STATUSES.includes(status)) return ['blocked', 'cancelled'].includes(status) ? status : null;
  return assessCodingCompletion(task, status, { readback: true })?.code ? null : status;
}

export function assessCodingCompletion(task, status, { readback = false, durablePostMerge = false, terminal } = {}) {
  if (requiresDirectorRead(task) && (status !== 'completed' || !usesShippingEvidence(task.result))) return {code:'DIRECTOR_PR_REQUIRED',error:'读取合同需要合并证据'};
  const selection = readTaskCodingSelection(task, { allowReleasedClaim: readback });
  if (!selection) {
    return { code: 'CODING_PATHWAY_SELECTION_REQUIRED', error: '开发任务完成前须在原单登记 Poteto PLAY、版本和验收标准' };
  }
  if (managedRepositories.hasToonflowCodingScope(task.payload?.map_scope) && status === 'completed' && !durablePostMerge && !readback
    && (task.result?.[TOONFLOW_POST_MERGE_RECEIPT] || (usesShippingEvidence(task.result)
      && (invalidToonflowFollowUp(task) || readToonflowPreparation(task)?.next_steps.length)))) {
    return { code: 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED', error: 'Toonflow 合并后由受保护结单写入原任务的待接棒凭证' };
  }
  if (usesShippingEvidence(task.result)) {
    const evidence = shippingAssessment(task, selection);
    if (status !== 'completed' || !deliveryMatches(task, evidence, terminal, readback) || !evidence?.verifier || evidence.pending_criteria.length) {
      return { code:'CODING_INDEPENDENT_EVIDENCE_REQUIRED', error:'须核对同一候选的独立验证和全部验收证据' };
    }
    return evidence;
  }
  const proof = task.result?.[verificationKey];
  if (!validFullVerification(task, selection, readback)) {
    return { code: 'CODING_PATHWAY_VERIFICATION_REQUIRED', error: '开发任务完成前须保存与原单及同一 PLAY 版本绑定的验收凭证' };
  }
  if (status === 'completed_no_pr' && (proof.pr_url != null || proof.head_sha != null)) {
    return { code: 'CODING_PATHWAY_COMPLETION_STATUS_REQUIRED', error: '验收凭证已绑定 PR，须确认该 PR 合并后按 completed 结单' };
  }
  if (requiresIndependentReview(task) && (proof.pr_url || proof.head_sha || task.payload?.registered_coding
    || managedRepositories.hasToonflowCodingScope(task.payload?.map_scope))) {
    const snapshot = readback && !task.claimed_by ? { ...task, claimed_by: selection.actor } : task;
    if (status !== 'completed' || !independentReview(snapshot)) {
      return { code: 'CODING_INDEPENDENT_EVIDENCE_REQUIRED', error: '须核对同一候选与原运行的独立评审和双版证据' };
    }
  }
  return null;
}

export function codingPathwayMutationError(task, patch, status) {
  const preparationError = toonflowPreparationMutationError(task, patch, status);
  if (preparationError) return preparationError;
  if (!patch || !CODING_MUTATION_TASK_TYPES.includes(task.task_type)
    && task.payload?.work_kind !== 'coding_mutation') return null;

  if (task.payload?.delivery_scope === 'pr_only' && Object.hasOwn(patch, 'ship_terminal'))
    return {code:'SHIP_TERMINAL_RESERVED', error:'仅交 PR 的回执由 Brain 读回 GitHub 后记录'};
  const reserved = managedCiRecoveryMutationError(patch);
  if (reserved) return reserved;
  const old = task.result ?? {};
  if ((old.director_delivery || old.verified_merge_reconciliation?.direct) && ['handoff','ship_terminal'].some(key => Object.hasOwn(patch,key) && !isDeepStrictEqual(patch[key],old[key]))) return {code:'DIRECTOR_DELIVERY_IMMUTABLE',error:'已验收的交付回执不可修改'};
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
    if (!readCodingSelection(firstSelection, { allowLegacy: false }) || firstSelection.source_revision !== investigationRevision
      || !isPotetoPlaybook(firstSelection.playbook)) {
      return { code: 'CODING_PATHWAY_SELECTION_REQUIRED', error: '须登记有效的 Poteto PLAY、版本和 DoD' };
    }
    if (!hasText(task.claimed_by) || firstSelection.actor !== task.claimed_by)
      return { code: 'CODING_PATHWAY_ACTOR_MISMATCH', error: '首次登记的 actor 必须与原单 claimed_by 完全一致' };
  }
  const touchesCandidate = Object.hasOwn(patch, 'ship_candidate');
  const touchesStage = Object.hasOwn(patch, stageKey);
  const touchesFull = Object.hasOwn(patch, verificationKey);
  const toonflowSeal = old.independent_e2e;
  const sameToonflowHead = !touchesCandidate || patch.ship_candidate?.head_sha === toonflowSeal?.head;
  if (toonflowSeal && managedRepositories.hasToonflowCodingScope(task.payload?.map_scope) && sameToonflowHead
    && toonflowSeal.head === old.ship_candidate?.head_sha && old[stageKey]?.pending_criteria?.length > 0
    && [verificationKey, stageKey, 'ship_candidate'].some(key => Object.hasOwn(patch, key)
      && !isDeepStrictEqual(patch[key], old[key]))) {
    return { code: 'TOONFLOW_POST_MERGE_RESERVED', error: 'Toonflow 合并后验收须由受保护入口写入' };
  }
  if (!touchesStage && !touchesFull && !touchesCandidate) return null;

  if (status !== task.status && RELAY_TERMINAL_STATUSES.includes(status)
    && ['ship_candidate', stageKey, verificationKey].some(key => Object.hasOwn(patch, key) && !isDeepStrictEqual(old[key], patch[key]))) {
    return { code: 'CODING_PATHWAY_COMPLETION_RESULT_IMMUTABLE', error: '结单前须先独立写入并核对当前候选和验收凭证' };
  }

  const next = { ...old, ...patch };
  const updatedTask = { ...task, result: next };
  const candidate = next.ship_candidate;
  if (touchesCandidate && (!preservesShippingEvidence(old,candidate)
    || (hasReportLinks(candidate) && (task.status !== 'in_progress'
      || !selection || !readShippingEvidence(updatedTask))))) {
    return {code:'SHIP_EVIDENCE_IMMUTABLE',error:'同一候选不得删除或替换既有证据'};
  }
  if (touchesCandidate && usesShippingEvidence(next)) {
    const candidateOnly = !touchesFull && !touchesStage;
    if (candidateOnly && (task.status !== 'in_progress' || !selection || candidate.actor !== task.claimed_by)) {
      return {code:'SHIP_CANDIDATE_INVALID',error:'候选必须绑定原执行者和运行中的原单'};
    }
    const error = isDeepStrictEqual(old.ship_candidate, candidate) ? null : baselineReportError(candidate, readTaskCodingSelection(updatedTask));
    if (error || candidateOnly) return error;
  }
  const stage = next[stageKey], previousStage = old[stageKey];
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

export function requiresIndependentReview(task) {
  return task.payload?.work_kind === 'coding_mutation' || task.payload?.base_sha != null
    || task.payload?.registered_coding === true || managedRepositories.hasToonflowCodingScope(task.payload?.map_scope);
}

export function independentBase(task) {
  if (usesShippingEvidence(task.result)) return readShippingEvidence(task)?.base;
  const proof = task.result?.independent_e2e;
  if (task.task_type !== 'dev' || !managedRepositories.supportsOrdinaryManagedCoding(proof?.repo)) return task.payload?.base_sha;
  return task.result?.[QA_STAGE_SEAL]?.base ?? proof.comparisons?.[0]?.base?.revision ?? proof.base?.revision ?? proof.base;
}

export function independentReview(task) {
  const { ship_candidate: candidate, coding_pathway_stage_verification: stage } = task.result ?? {};
  const repo = task.payload?.base_repo ?? candidate?.repo;
  const base = independentBase(task);
  if (!candidate || task.result.coding_pathway_qa_failure || candidate.repo !== repo || !revision.test(base ?? '')
    || candidate.pr_url !== `https://github.com/${repo}/pull/${candidate.pr_number}`
    || (managedRepositories.hasToonflowCodingScope(task.payload?.map_scope)
      && !managedRepositories.matchesToonflowCodingPayload(task.payload))) return null;
  const phased = [QA_STAGE_SEAL, TOONFLOW_POST_MERGE_RECEIPT, WORKSPACE_POST_MERGE_RECEIPT]
    .some(key => task.result[key]);
  const pending = phased ? stage?.pending_criteria : [];
  return readIndependentE2E(task, {repo, base, head:candidate.head_sha, pr:candidate.pr_number}, pending);
}

export function readShippingCandidate(task) {
  const selection = readTaskCodingSelection(task, {allowReleasedClaim:true});
  const evidence = shippingAssessment(task,selection);
  if (!evidence) return null;
  const {actor,playbook,source_revision} = selection;
  return {...evidence, actor,playbook,source_revision};
}
export function readShippingEvidence(task) {
  const evidence = shippingAssessment(task,readTaskCodingSelection(task,{allowReleasedClaim:true}));
  return evidence?.verifier ? evidence : null;
}
