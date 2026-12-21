'use strict';

const {isDeepStrictEqual}=require('node:util');
const { createHash } = require('node:crypto');
const { isRegisteredCodingTask, validBaseBranch } = require('./managed-coding-repositories.cjs');

const OWNER = 'poteto:independent-qa-author';
const CECELIA_REPO = 'perfectuser21/cecelia';
const HEADED_REPOS = Object.freeze({ cecelia: CECELIA_REPO, 'zenithjoy-workspace': 'perfectuser21/zenithjoy-workspace' });
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function criteriaDigest(criteria) {
  return Array.isArray(criteria) && criteria.length > 0
    && new Set(criteria).size === criteria.length && criteria.every(item => typeof item === 'string'
      && item.trim()) && Buffer.byteLength(JSON.stringify(criteria)) <= 1024 * 1024
    ? digest(criteria) : null;
}

function childId(parts) {
  const hash = digest(['poteto-qa-case-author/v1', ...parts]);
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-${((parseInt(hash[16],16)&3)|8).toString(16)}${hash.slice(17,20)}-${hash.slice(20,32)}`;
}

function headedRepo(task) {
  const repo = task?.payload?.repo;
  return typeof repo === 'string' && Object.hasOwn(HEADED_REPOS, repo) ? HEADED_REPOS[repo] : null;
}

function headedAuthorTask(task) {
  const payload = task?.payload;
  return task?.task_type === 'dev' && task.executor_kind === 'headed-session'
    && headedRepo(task) !== null && payload.work_kind === 'coding_mutation'
    && payload.headed_manual === 'true' && (payload.mode == null || payload.mode === 'headed')
    && payload.current_run_id == null && UUID.test(payload.routing_receipt_id ?? '')
    && SHA.test(payload.base_sha ?? '') && /^cp-[a-z0-9][a-z0-9_-]{0,119}$/.test(payload.branch ?? '');
}

function authorBinding(task) {
  const payload = task?.payload;
  const candidate = task?.result?.ship_candidate;
  const failure = task?.result?.coding_pathway_qa_failure;
  const criteria = task?.result?.coding_pathway_selection?.acceptance;
  const checksum = criteriaDigest(criteria);
  const headed = headedAuthorTask(task);
  const registered = isRegisteredCodingTask(task) && task.executor_kind === 'external-worker'
    && UUID.test(payload.current_run_id) && validBaseBranch(payload.base_ref.slice(11))
    && [payload.base_repo,payload.base_repo.split('/')[1]].includes(payload.repo);
  if ((!headed && !registered) || task.status !== 'in_progress' || !UUID.test(task.id)
    || !checksum || !candidate
    || criteria.length > 64 || !criteria.every(c => Buffer.byteLength(c) <= 4096)
    || candidate.task_id !== task.id || !task.claimed_by || candidate.actor !== task.claimed_by
    || candidate.repo !== (headed ? headedRepo(task) : payload.base_repo)
    || !Number.isSafeInteger(candidate.pr_number) || candidate.pr_number <= 0
    || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || candidate.pr_url !== `https://github.com/${candidate.repo}/pull/${candidate.pr_number}`) return null;
  const base = headed ? failure?.base : payload.base_sha;
  const developmentRun = headed ? null : payload.current_run_id;
  if (!SHA.test(base ?? '') || !SHA.test(candidate.head_sha) || candidate.head_sha === base
    || failure?.code !== 'CODING_MERGE_INDEPENDENT_CASE_MISSING' || failure.exit_code !== 78
    || failure.repo !== candidate.repo || failure.pr !== candidate.pr_number || failure.base !== base
    || failure.head !== candidate.head_sha || failure.development_run_id !== developmentRun
    || !UUID.test(failure.run_id) || failure.run_id === developmentRun || failure.criteria_sha256 !== checksum) return null;
  const authorTask = childId([task.id, developmentRun, candidate.repo, candidate.pr_number, base, candidate.head_sha, checksum]);
  return { task_id:task.id, author_task_id:authorTask, repo:candidate.repo, pr:candidate.pr_number,
    base, head:candidate.head_sha, development_run_id:developmentRun,
    failed_qa_run_id:failure.run_id, criteria_sha256:checksum, criteria:[...criteria] };
}

function qaRunId(parts) {
  const hash = digest(parts);
  return [hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20,32)].join('-');
}

function authorRunId(parent, binding, attempt) {
  if (!binding || !Number.isSafeInteger(attempt) || attempt < 0
    || !isDeepStrictEqual(authorBinding(parent),binding)) return null;
  const {task_id,development_run_id,repo,pr,base,head,criteria_sha256,author_task_id,failed_qa_run_id}=binding;
  return qaRunId([task_id,development_run_id,parent.claimed_by,repo,pr,base,head,criteria_sha256,
    'case-author',author_task_id,failed_qa_run_id,attempt]);
}

function matchesChild(child, binding) {
  return child?.id === binding.author_task_id && child.parent_task_id === binding.task_id
    && child.task_type === 'codex_test_gen' && child.executor_kind === 'external-worker'
    && child.claimed_by === OWNER && isDeepStrictEqual(child.payload?.registered_qa_author, binding);
}

// These codes are emitted by the protected launcher, never by its model subprocess.
const AUTHOR_FAILURES = Object.freeze({
  75: ['launcher', 'unavailable'], // older launcher's temporary-failure exit
  80: ['launcher', 'internal_failure'],
  81: ['admission', 'identity_mismatch'],
  82: ['context', 'unavailable'],
  83: ['author', 'model_unavailable'],
  84: ['author', 'invalid_response'],
  85: ['author', 'insufficient_proposals'],
  86: ['review', 'model_unavailable'],
  87: ['review', 'invalid_response'],
  88: ['review', 'rejected'],
  89: ['registrar', 'unavailable'],
  90: ['registrar', 'rejected'],
  91: ['registrar', 'unconfirmed'],
  92: ['author', 'invalid_proposal'],
});

function authorOutcome(exitCode, signal, currentProtocol = false) {
  if (exitCode === 0 && signal === null) return null;
  if (exitCode === null || signal != null) return {stage:'launcher', category:'interrupted'};
  if (exitCode === 1) return {stage:'launcher', category:currentProtocol ? 'incompatible_launcher' : 'unclassified'};
  const [stage, category] = AUTHOR_FAILURES[exitCode] ?? AUTHOR_FAILURES[80];
  return {stage, category};
}

function validAuthorOutcome(exitCode, signal, outcome) {
  if (!outcome || (exitCode === 0 && signal === null)) return false;
  return isDeepStrictEqual(outcome,authorOutcome(exitCode,signal,true))
    || (exitCode === 1 && signal === null && isDeepStrictEqual(outcome,authorOutcome(1,null,false)));
}

function retryableAuthorOutcome(outcome) {
  return outcome != null && ['unavailable','model_unavailable','interrupted'].includes(outcome.category);
}

const FEEDBACK_FIELDS = 'binding_sha256,criteria_sha256,criterion_sha256,kind,proposal_sha256,reason,round';
const FEEDBACK_REASONS = Object.freeze({
  repairable: ['missing_observation','wrong_entrypoint','weak_assertion','incomplete_coverage'],
  product_decision: ['ambiguous_requirement'],
  terminal: ['invalid_evidence','unrelated_scope'],
  approved: ['accepted'],
});
// This schema goes directly to Codex exec. Keep schema choices and the
// protected receipt parser on the same fixed reason vocabulary.
const rejectionKinds=Object.keys(FEEDBACK_REASONS).filter(kind=>kind!=='approved');
const decisionFields={kind:{type:'string',enum:rejectionKinds},
  reason:{type:'string',enum:rejectionKinds.flatMap(kind=>FEEDBACK_REASONS[kind])},
  criterion_sha256:{type:'string'},proposal_sha256:{type:'string'}};
const reviewDecisionSchema={type:'object',additionalProperties:false,
  required:['approved','proposals_sha256','feedback'],properties:{approved:{type:'boolean'},proposals_sha256:{type:'string'},
    feedback:{anyOf:[{type:'null'},{type:'object',additionalProperties:false,required:Object.keys(decisionFields),properties:decisionFields}]}}};
const FEEDBACK_SHA = /^[0-9a-f]{64}$/;

function caseReviewDecisionSchema(input) {
  if (!Object.hasOwn(input,'revised_target')) {
    const schema=structuredClone(reviewDecisionSchema);
    const rejection=schema.properties.feedback.anyOf.find(option=>option.type==='object');
    rejection.required.push('detail');
    rejection.properties.detail={anyOf:[{type:'null'},{type:'object',additionalProperties:false,
      required:['gap','expected_output'],properties:{gap:{type:'string'},expected_output:{type:'string'}}}]};
    return schema;
  }
  const {revised_target:target,targets,proposals_sha256:group} = input;
  const names=['criterion_sha256','proposal_sha256'];
  const validHash=value=>typeof value==='string' && FEEDBACK_SHA.test(value);
  if (!validHash(group) || !target || Object.keys(target).length!==names.length
    || !names.every(name=>validHash(target[name])) || !Array.isArray(targets)
    || targets.filter(item=>isDeepStrictEqual(item,target)).length!==1)
    throw Error('poteto_qa_review_binding_invalid');

  const schema=structuredClone(reviewDecisionSchema);
  schema.properties.proposals_sha256.enum=[group];
  const rejection=schema.properties.feedback.anyOf.find(option=>option.type==='object');
  for (const name of names) rejection.properties[name].enum=[target[name]];
  return schema;
}

function materialDecisionSchema(comparison) {
  const names=['criterion_sha256','previous_proposal_sha256','proposal_sha256','reason'];
  if (!names.slice(0,3).every(k=>typeof comparison[k]==='string' && FEEDBACK_SHA.test(comparison[k]))
    || !FEEDBACK_REASONS.repairable.includes(comparison.reason)) throw Error('poteto_qa_material_binding_invalid');
  const properties={material_change:{type:'boolean'}};
  for (const name of names) properties[name]={type:'string',enum:[comparison[name]]};
  return {type:'object',additionalProperties:false,required:Object.keys(properties),properties};
}

function authorFeedbackBinding(pin) {
  return digest(['poteto-qa-author-feedback/v1', pin.task_id,pin.author_task_id,pin.run_id,
    pin.development_run_id,pin.failed_qa_run_id,pin.repo,pin.pr,pin.base,pin.head,pin.criteria_sha256]);
}

function validFeedbackRow(pin,row) {
  return row && typeof row === 'object' && !Array.isArray(row) && typeof row.kind === 'string' && Object.keys(row).sort().join(',') === FEEDBACK_FIELDS
    && row.binding_sha256 === authorFeedbackBinding(pin) && row.criteria_sha256 === pin.criteria_sha256
    && [row.criteria_sha256,row.criterion_sha256,row.proposal_sha256].every(v=>typeof v==='string' && FEEDBACK_SHA.test(v))
    && Object.hasOwn(FEEDBACK_REASONS,row.kind) && FEEDBACK_REASONS[row.kind].includes(row.reason);
}

function validAuthorFeedback(pin, rows) {
  if (pin?.phase!=='case-author' || !Array.isArray(rows) || rows.length<1 || rows.length>2) return false;
  const [first,revision] = rows;
  if (!validFeedbackRow(pin,first) || first.round!==0 || first.kind==='approved') return false;
  return rows.length===1 || (first.kind==='repairable' && validFeedbackRow(pin,revision) && revision.round===1
    && first.criterion_sha256===revision.criterion_sha256 && first.proposal_sha256!==revision.proposal_sha256);
}

// Review approval is an observation; only the registrar/QA process can return success.
function feedbackMatchesState(pin,rows,status,exitCode) {
  return validAuthorFeedback(pin,rows) && (status==='running'
    || (status==='exited' && (exitCode!==0 || rows.at(-1).kind==='approved')));
}

function writeAuthorFeedback(pin, event) {
  const row={...event,criteria_sha256:pin.criteria_sha256,binding_sha256:authorFeedbackBinding(pin)};
  if (pin.phase!=='case-author' || ![0,1].includes(row.round) || !validFeedbackRow(pin,row)) {
    throw Error('poteto_qa_author_feedback_invalid');
  }
  const bytes=Buffer.from(JSON.stringify(row)+'\n');
  let written;
  try { written = require('node:fs').writeSync(3,bytes); }
  catch (cause) { throw Error('poteto_qa_author_feedback_unconfirmed',{cause}); }
  if (written!==bytes.length) throw Error('poteto_qa_author_feedback_unconfirmed');
}

module.exports = { caseReviewDecisionSchema, materialDecisionSchema, reviewDecisionSchema, authorFeedbackBinding, validAuthorFeedback, feedbackMatchesState, writeAuthorFeedback, authorOutcome, validAuthorOutcome, retryableAuthorOutcome, OWNER, CECELIA_REPO, headedRepo, criteriaDigest, headedAuthorTask, authorBinding, qaRunId, authorRunId, matchesChild };
