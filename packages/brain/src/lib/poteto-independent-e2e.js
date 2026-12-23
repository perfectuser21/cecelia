import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { CODING_QA_FAILURE, failureCode } from './coding-qa-failure.js';
import {validateF1Evidence} from '../f1-authority-evidence/evidence.js';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { hasCompleteCodingPathwayEvidence, readTaskCodingSelection } from './coding-pathway-completion.js';

const digest = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const encoding = /^[A-Za-z0-9_-]+$/;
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

export function readSignedIndependentBody(envelope, publicKey) {
  if (!publicKey || typeof envelope?.body !== 'string' || envelope.body.length > 65536 || !encoding.test(envelope.body)
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86 || !encoding.test(envelope.signature)) return null;

  try {
    const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
    const body = Buffer.from(envelope.body, 'base64url');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, body, key, Buffer.from(envelope.signature, 'base64url'))) return null;
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

export function readIndependentE2E(task, identity, publicKey, stagePending = [], authority = null) {
  const proof = readSignedIndependentBody(task.result.independent_e2e, publicKey);
  return proof ? verifyIndependentE2EClaims(task, identity, proof, stagePending, authority) : null;
}

const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export function blocksDirectQa(task, { repo, pr, head }, qaRunId) {
  if (!Object.hasOwn(task.result, CODING_QA_FAILURE)) return false;
  const failure = task.result[CODING_QA_FAILURE];
  const candidate = task.result.ship_candidate;
  const criteria = author.criteriaDigest(task.result.coding_pathway_selection?.acceptance);
  if (!failure || repo !== author.CECELIA_REPO || !author.headedAuthorTask(task)
    || author.headedRepo(task) !== repo || !criteria || !run(task.id) || !text(task.claimed_by)
    || candidate?.actor !== task.claimed_by || candidate.task_id !== task.id || candidate.repo !== repo
    || candidate.pr_number !== pr || !revision(head) || candidate.head_sha !== head) return true;
  const { history = [], ...last } = failure;
  if (!Array.isArray(history)) return true;
  return [...history, last].some(row => {
    if (!row || Object.hasOwn(row, 'history') || row.head === head || row.run_id === qaRunId
      || row.repo !== repo || row.pr !== pr
      || !revision(row.head) || !revision(row.base) || row.head === row.base
      || row.development_run_id !== null || row.criteria_sha256 !== criteria
      || (row.exit_code !== null && (!Number.isInteger(row.exit_code) || row.exit_code <= 0 || row.exit_code > 255))
      || row.code !== failureCode(row.exit_code)) return true;
    const seed = [task.id, null, candidate.actor, repo, pr, row.base, row.head];
    if (row.authority_digest !== undefined) {
      if (!hash(row.authority_digest)) return true;
      seed.push(row.authority_digest);
    }
    seed.push(criteria);
    if (row.retry !== null) {
      if (typeof row.retry !== 'string' || !/^[1-9][0-9]{0,19}$/.test(row.retry)) return true;
      seed.push(row.retry);
    }
    return author.qaRunId(seed) !== row.run_id;
  });
}

export function canRefreshIndependentE2E(task, identity, publicKey, authority) {
  const previous = readSignedIndependentBody(task.result.independent_e2e, publicKey);
  const direct = previous?.schema_version === 'poteto-direct-cli-e2e/v1';
  const pair = previous?.comparisons?.[0] ?? previous;
  const base = direct ? pair.base?.revision : previous?.base;
  const head = direct ? pair.head?.revision : previous?.head;
  if (identity.repo !== 'perfectuser21/cecelia' || !previous || blocksDirectQa(task, identity, previous.qa_run_id)
    || task.result[QA_STAGE_SEAL] || previous.stage_approval_sha256 !== undefined
    || ![base, head].every(sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha))
    || (base === identity.base && head === identity.head)) return false;
  const priorIdentity = { repo: identity.repo, pr: identity.pr, base, head };
  const ship_candidate = { ...task.result.ship_candidate, head_sha: head };
  const priorTask = { ...task, result: { ...task.result, ship_candidate } };
  if (direct) return Boolean(readDirectClaims(priorTask, priorIdentity, previous, [], authority));
  return Boolean(verifyIndependentE2EClaims(priorTask, priorIdentity, previous, [], authority));
}

export function verifyIndependentE2EClaims(task, identity, proof, stagePending = [], authority = null) {
  if (proof?.schema_version === 'poteto-direct-cli-e2e/v1') {
    if (task.result.coding_pathway_stage_verification?.pending_criteria?.length && !hasCompleteCodingPathwayEvidence(task)) return null;
    if (blocksDirectQa(task, identity, proof.qa_run_id)) return null;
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
  if (pending.length === proof.evidence.length || (approvalHash !== undefined && !independentlyApproved.length)) return null;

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
  } else if (p.f1_authority !== undefined || p.f1_base_layers !== undefined || identity.authority_digest !== undefined) return null;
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
