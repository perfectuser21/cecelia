import {validateF1Evidence} from '../f1-authority-evidence/evidence.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hasCompleteCodingPathwayEvidence, readTaskCodingSelection } from './coding-pathway-completion.js';

const digest = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => typeof value === 'string' && digest.test(value);
const caseId = /^[a-z][a-z0-9-]{0,63}$/;
const caseBinding = value => (value?.case_id === null || caseId.test(value?.case_id ?? ''))
  && value?.case_pin?.kind === 'sha256' && hash(value.case_pin.value);
const run = value => typeof value === 'string' && runId.test(value);
const output = value => text(value?.observation) && hash(value.sha256);
const nativeRun = value => run(value?.thread_id) && hash(value.events_sha256)
  && ['PASS', 'PASS+NOTES', 'FAIL'].includes(value.verdict);
export const QA_STAGE_SEAL = 'qa_stage_seal';

export function readIndependentE2E(task, identity, stagePending = [], authority) {
  const proof = task.result?.independent_e2e;
  return proof ? verifyIndependentE2EClaims(task, identity, proof, stagePending, authority) : null;
}

export function verifyIndependentE2EClaims(task, identity, proof, stagePending = [], authority) {
  if (task.result?.coding_pathway_qa_failure || !task.result?.ship_candidate || !Array.isArray(stagePending)) return null;
  if (proof?.schema_version === 'poteto-direct-cli-e2e/v1') {
    if (task.result.coding_pathway_stage_verification?.pending_criteria?.length && !hasCompleteCodingPathwayEvidence(task)) return null;
    return readDirectClaims(task, identity, proof, stagePending, authority);
  }
  if (identity.base === identity.head || proof?.schema_version !== 'poteto-independent-e2e/v1') return null;
  const selection = readTaskCodingSelection(task);
  if (!selection) return null;
  const developmentRun = task.payload?.current_run_id ?? null;
  const developmentActor = task.result.ship_candidate.actor;
  if (proof.task_id !== task.id
    || proof.repo !== identity.repo || proof.pr !== identity.pr || proof.base !== identity.base || proof.head !== identity.head
    || proof.development_run_id !== developmentRun || (developmentRun !== null && !run(developmentRun))
    || (developmentRun === null && task.payload?.mode === 'headless') || proof.development_actor !== developmentActor
    || !run(proof.qa_run_id) || proof.qa_run_id === proof.development_run_id
    || !text(proof.qa_actor) || proof.qa_actor.trim() !== proof.qa_actor || proof.qa_actor === developmentActor.trim()
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || !['PASS', 'PASS+NOTES'].includes(proof.verdict) || (proof.verdict === 'PASS+NOTES' && !text(proof.notes))
    || !nativeRun(proof.codex?.base) || !nativeRun(proof.codex?.head)
    || proof.codex.base.thread_id === proof.codex.head.thread_id || proof.codex.head.verdict !== proof.verdict
    || !Array.isArray(proof.evidence) || proof.evidence.length !== selection.acceptance.length) return null;

  const pending = [];
  const independentlyApproved = [];
  const approvalHash = proof.stage_approval_sha256;
  if (approvalHash !== undefined && !hash(approvalHash)) return null;
  for (const [index, item] of proof.evidence.entries()) {
    if (item?.criterion !== selection.acceptance[index]) return null;
    if (item.stage_approval_sha256 !== undefined) {
      if (item.pending !== 'after_merge' || item.stage_approval_sha256 !== approvalHash) return null;
      independentlyApproved.push(item.criterion);
    }
    if (item.pending === 'after_merge' && stagePending.includes(item.criterion)) pending.push(item.criterion);
    else if (item.pending !== undefined || !hash(item.input_sha256) || !output(item.base) || !output(item.head)) return null;
    else {
      const legacyCases = item.base.case_id === undefined && item.base.case_pin === undefined
        && item.head.case_id === undefined && item.head.case_pin === undefined;
      if (!legacyCases && (!caseBinding(item.base) || !caseBinding(item.head)
        || item.base.case_id !== item.head.case_id
        || item.base.case_pin.kind !== item.head.case_pin.kind
        || item.base.case_pin.value !== item.head.case_pin.value)) return null;
    }
  }
  if (authority && !validateF1Evidence(proof, authority, identity)) return null;
  if (pending.length !== stagePending.length || pending.length === proof.evidence.length || (approvalHash !== undefined && !independentlyApproved.length)) return null;

  return { qa_run_id: proof.qa_run_id, qa_actor: proof.qa_actor, verdict: proof.verdict,
    base: proof.base, head: proof.head, pending_criteria: pending,
    ...(approvalHash && { stage_approval_sha256: approvalHash,
      stage_approval_pending_criteria: independentlyApproved }) };
}


const sha256 = value => createHash('sha256').update(value).digest('hex');

function readDirectClaims(task, identity, p, pending, authority) {
  const selection = readTaskCodingSelection(task);
  const candidate = task.result?.ship_candidate;
  const devRun = task.payload?.current_run_id ?? null;
  if (authority != null) {
    if ((identity.authority_digest !== undefined && identity.authority_digest !== authority.digest)
      || !Array.isArray(p.checks) || p.checks.some(row => row?.input_sha256 !== p.input_sha256)
      || !validateF1Evidence({ ...p, evidence: p.checks }, authority, identity)
      || !Array.isArray(p.f1_base_layers) || p.f1_base_layers.length !== authority.layers.length
      || !authority.layers.every((layer, index) => {
        const row = p.f1_base_layers[index];
        return row?.revision === identity.base && Number.isInteger(row.exit_code)
          && row.exit_code >= 0 && row.exit_code <= 255 && hash(row.artifact_sha256) && hash(row.observation_sha256)
          && ['layer','case_id','criterion','driver_path','content_sha256'].every(key => row[key] === layer[key]);
      })) return null;
  } else if (authority === null && (p.f1_authority !== undefined || p.f1_base_layers !== undefined || identity.authority_digest !== undefined)) return null;
  if (!Array.isArray(pending) || pending.length || !selection || !candidate
    || task.result[QA_STAGE_SEAL]
    || identity.repo !== 'perfectuser21/cecelia' || identity.repo !== p.repo || candidate.repo !== p.repo
    || !Number.isSafeInteger(p.pr) || p.pr < 1 || p.pr !== identity.pr || p.pr !== candidate.pr_number
    || !run(p.task_id) || p.task_id !== task.id || p.task_id !== candidate.task_id
    || !text(p.branch) || p.branch !== task.payload?.branch || candidate.head_sha !== identity.head
    || identity.base === identity.head || !run(p.qa_run_id)
    || p.development_run_id !== devRun || (devRun === null ? task.payload?.mode === 'headless'
      : !run(devRun) || devRun === p.qa_run_id)
    || !text(p.actor) || p.actor.trim() !== p.actor || !text(candidate.actor)
    || task.claimed_by !== candidate.actor || candidate.actor.trim() === p.actor || p.development_actor !== candidate.actor
    || selection.actor !== candidate.actor || p.playbook !== selection.playbook
    || p.source_revision !== selection.source_revision || !text(selection.intent)
    || p.intent_sha256 !== sha256(selection.intent)
    || (p.description_sha256 !== undefined && (typeof task.description !== 'string' || p.description_sha256 !== sha256(task.description)))
    || !hash(p.input_sha256) || !['PASS','PASS+NOTES'].includes(p.verdict)
    || (p.verdict === 'PASS+NOTES' && !hash(p.notes))) return null;
  const comparisons = p.comparisons === undefined ? [p] : p.comparisons;
  if (!Array.isArray(comparisons) || !comparisons.length) return null;
  let covered = 0;
  for (const pair of comparisons) {
    const count = pair === p && pair.count === undefined ? selection.acceptance.length : pair?.count;
    if (!Number.isSafeInteger(count) || count <= 0 || !run(pair.thread_id) || pair.thread_id === devRun
      || !hash(pair.events_sha256) || !hash(pair.digest) || !hash(pair.base?.input_sha256)
      || (comparisons.length === 1 && pair.base.input_sha256 !== p.input_sha256)) return null;
    covered += count;
    for (const side of ['base','head']) {
      const row = pair[side];
      if (!/^[0-9a-f]{40}$/.test(row?.revision ?? '') || row.revision !== identity[side]
        || row.input_sha256 !== pair.base.input_sha256 || !hash(row.output_sha256)
        || !Number.isInteger(row.code) || row.code < 0 || row.code >= 125 || (side === 'head' && row.code !== 0)) return null;
    }
  }
  if (covered !== selection.acceptance.length) return null;
  if (p.criteria_sha256 !== sha256(JSON.stringify(selection.acceptance)) || !Array.isArray(p.checks)
    || !p.checks.length || p.checks.length !== selection.acceptance.length
    || !selection.acceptance.every((criterion, i) => p.checks[i]?.passed === true && p.checks[i].pending === undefined
      && p.checks[i].criterion_sha256 === sha256(criterion) && hash(p.checks[i].reason_sha256))) return null;
  return { qa_run_id: p.qa_run_id, qa_actor: p.actor, verdict: p.verdict,
    base: identity.base, head: identity.head, pending_criteria: [] };
}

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
