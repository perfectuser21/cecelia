import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isBoundProtectedCriterion } from './poteto-qa-cases.mjs';
import authority from './qa-author-contract.cjs';

export const stageDecisionJournalSchema = 'poteto-qa-stage-decision/v1';
export const POTETO_QA_STAGE_DECISION_ROOT = '/usr/local/var/cecelia/poteto-qa-stage-decisions';
const identityFields = ['task_id', 'repo', 'pr', 'base', 'head', 'criteria_sha256'];
const commonFields = ['schema_version', 'action', ...identityFields, 'development_actor', 'development_run_id',
  'reviewer', 'claim_id', 'materials', 'previous_receipt_sha256', 'issued_at'];
const completeFields = [...commonFields, 'pending_criteria', 'review_thread_id'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[a-f0-9]{40}$/u;
const checksum = /^[a-f0-9]{64}$/u;
const base64url = /^[A-Za-z0-9_-]+$/u;
const maxBodyLength = 384 * 1024;
const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const fail = reason => { throw new Error('poteto_qa_stage_decision_' + reason); };
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const text = (value, max = 4096) => typeof value === 'string' && value.length > 0
  && value === value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= max;

function exactFields(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function validIdentity(value) {
  return matches(uuid, value?.task_id) && value.repo === authority.CECELIA_REPO
    && Number.isSafeInteger(value.pr) && value.pr > 0
    && matches(revision, value.base) && matches(revision, value.head) && value.base !== value.head
    && matches(checksum, value.criteria_sha256);
}

function validCriteria(criteria) {
  return Array.isArray(criteria) && criteria.length <= 64 && criteria.every(item => text(item))
    && new Set(criteria).size === criteria.length;
}

function orderedSubset(items, universe) {
  const selected = new Set(items);
  return isDeepStrictEqual(universe.filter(item => selected.has(item)), items);
}

function validMaterials(materials) {
  return Array.isArray(materials) && materials.length <= 64
    && materials.every(row => exactFields(row, ['criterion', 'sha256'])
      && text(row.criterion) && matches(checksum, row.sha256))
    && new Set(materials.map(row => row.criterion)).size === materials.length;
}

export function verifyStageDecisionEnvelope(envelope, publicKey) {
  if (!exactFields(envelope, ['body', 'signature']) || !matches(base64url, envelope.body)
    || envelope.body.length > maxBodyLength || !matches(base64url, envelope.signature)
    || envelope.signature.length !== 86) fail('envelope_invalid');
  const bytes = Buffer.from(envelope.body, 'base64url');
  const signature = Buffer.from(envelope.signature, 'base64url');
  if (bytes.toString('base64url') !== envelope.body || signature.toString('base64url') !== envelope.signature) {
    fail('envelope_invalid');
  }
  let key;
  try { key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey); }
  catch { fail('signature_invalid'); }
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, signature)) fail('signature_invalid');

  let body;
  try { body = JSON.parse(bytes.toString('utf8')); } catch { fail('envelope_invalid'); }
  const isDecision = body?.action === 'complete';
  if (!Buffer.from(JSON.stringify(body)).equals(bytes)
    || !exactFields(body, isDecision ? completeFields : commonFields)
    || body.schema_version !== stageDecisionJournalSchema
    || !(body.action === 'claim' || isDecision)) fail('envelope_invalid');
  if (!validIdentity(body) || !text(body.development_actor, 256)
    || !(body.development_run_id === null || matches(uuid, body.development_run_id))) fail('identity_mismatch');
  if (!text(body.reviewer, 256) || body.reviewer === body.development_actor) fail('reviewer_invalid');
  if (!matches(uuid, body.claim_id) || body.claim_id === body.task_id || body.claim_id === body.development_run_id) {
    fail('claim_mismatch');
  }
  if (!(body.previous_receipt_sha256 === null || matches(checksum, body.previous_receipt_sha256))) {
    fail('predecessor_mismatch');
  }
  if (!validMaterials(body.materials)) fail('materials_invalid');
  const issued = typeof body.issued_at === 'string' ? Date.parse(body.issued_at) : NaN;
  if (!Number.isSafeInteger(issued) || new Date(issued).toISOString() !== body.issued_at) fail('expired');
  if (isDecision && (!validCriteria(body.pending_criteria) || !matches(uuid, body.review_thread_id)
    || [body.task_id, body.development_run_id, body.claim_id].includes(body.review_thread_id))) fail('criteria_invalid');
  return { ...body, receipt_sha256: digest(bytes) };
}

function candidateTime(context) {
  const { identity, acceptance, stagePending, developmentActor, developmentRunId, candidateRecordedAt } = context ?? {};
  const recorded = typeof candidateRecordedAt === 'string' ? Date.parse(candidateRecordedAt) : candidateRecordedAt;
  if (!validIdentity(identity) || !text(developmentActor, 256)
    || !(developmentRunId === null || matches(uuid, developmentRunId)) || !Number.isSafeInteger(recorded)
    || !validCriteria(acceptance) || acceptance.length === 0 || !validCriteria(stagePending)
    || authority.criteriaDigest(acceptance) !== identity.criteria_sha256 || !orderedSubset(stagePending, acceptance)) {
    fail('context_invalid');
  }
  return recorded;
}

function validateForCandidate(value, context, recorded, time) {
  if (!identityFields.every(key => value[key] === context.identity[key]) || value.development_actor !== context.developmentActor
    || value.development_run_id !== context.developmentRunId) fail('identity_mismatch');
  const issued = Date.parse(value.issued_at);
  if (!Number.isSafeInteger(time) || issued > time || time - issued >= maxAgeMs || issued < recorded) fail('expired');
  const materialCriteria = value.materials.map(row => row.criterion);
  if (!orderedSubset(materialCriteria, context.acceptance)) fail('materials_invalid');
  if (value.action === 'complete' && (value.pending_criteria.length >= context.acceptance.length
    || !orderedSubset(value.pending_criteria, context.stagePending)
    || value.pending_criteria.some(criterion => materialCriteria.includes(criterion)
      || isBoundProtectedCriterion(context.identity.repo, criterion)))) fail('criteria_invalid');
  return value;
}

function includesMaterials(previous, next) {
  return previous.every(old => next.some(row => row.criterion === old.criterion && row.sha256 === old.sha256));
}

function allowsNewReview(previous, claim) {
  return previous.reviewer === claim.reviewer && claim.issued_at >= previous.issued_at
    && previous.claim_id !== claim.claim_id && claim.materials.length > previous.materials.length
    && includesMaterials(previous.materials, claim.materials)
    && (previous.pending_criteria.length === 0
      || claim.materials.some(row => previous.pending_criteria.includes(row.criterion)));
}

function matchesClaim(decision, claim) {
  return decision.claim_id === claim.claim_id && decision.reviewer === claim.reviewer
    && decision.previous_receipt_sha256 === claim.previous_receipt_sha256
    && decision.issued_at >= claim.issued_at && isDeepStrictEqual(decision.materials, claim.materials);
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function createStageDecisionJournal({ root, publicKey, ownerUid = 0, readerGid = 450,
  now = Date.now, protectParents = true, getuid = process.getuid } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || path.dirname(root) === root
    || !Number.isSafeInteger(ownerUid) || ownerUid < 0 || !Number.isSafeInteger(readerGid) || readerGid < 0) {
    fail('configuration_invalid');
  }

  function directoryExists(directory, managed = true) {
    let state;
    try { state = fs.lstatSync(directory); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (!state.isDirectory() || fs.realpathSync(directory) !== directory
      || (managed ? state.uid !== ownerUid || state.gid !== readerGid || (state.mode & 0o777) !== 0o750
        : ![0, ownerUid].includes(state.uid) || (state.mode & 0o022) !== 0)) fail('path_unprotected');
    return true;
  }

  function verifyParents() {
    if (!protectParents) return;
    for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
      if (!directoryExists(directory, false)) fail('path_unprotected');
      if (directory === path.dirname(directory)) return;
    }
  }

  function installDirectory(target, populate) {
    const parent = path.dirname(target);
    const temporary = fs.mkdtempSync(path.join(parent, '.stage-decision-'));
    try {
      populate?.(temporary);
      fs.chownSync(temporary, ownerUid, readerGid);
      fs.chmodSync(temporary, 0o750);
      syncDirectory(temporary);
      try { fs.renameSync(temporary, target); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !directoryExists(target)) throw error;
        return false;
      }
      syncDirectory(parent);
      return true;
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }

  function put(target, envelope) {
    return installDirectory(target, directory => {
      const fd = fs.openSync(path.join(directory, 'receipt.json'), 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(envelope) + '\n');
        fs.fchownSync(fd, ownerUid, readerGid);
        fs.fchmodSync(fd, 0o640);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    });
  }

  function readRecord(directory, validate) {
    if (!directoryExists(directory)) return null;
    let fd;
    try {
      fd = fs.openSync(path.join(directory, 'receipt.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const state = fs.fstatSync(fd);
      if (!state.isFile() || state.nlink !== 1 || state.uid !== ownerUid || state.gid !== readerGid
        || (state.mode & 0o777) !== 0o640 || state.size <= 0 || state.size > maxBodyLength + 128) fail('record_invalid');
      return validate(verifyStageDecisionEnvelope(JSON.parse(fs.readFileSync(fd, 'utf8')), publicKey));
    } catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ELOOP'].includes(error.code)) fail('record_invalid');
      throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  function slot(context, previous) {
    const name = digest(JSON.stringify([stageDecisionJournalSchema, ...identityFields.map(key => context.identity[key]), previous]));
    return { claim: path.join(root, name + '-claim'), decision: path.join(root, name + '-decision') };
  }

  function verdict(state, claim, decision) {
    return { state, claim_id: claim.claim_id, receipt_sha256: (decision ?? claim).receipt_sha256, claim,
      ...(decision ? { decision } : {}) };
  }

  function current(context, validate) {
    if (!directoryExists(root)) return null;
    let latest = null;
    for (let count = 0; count <= context.acceptance.length; count++) {
      const previous = latest?.decision ?? null;
      const previousDigest = previous?.receipt_sha256 ?? null;
      const target = slot(context, previousDigest);
      const claim = readRecord(target.claim, validate);
      if (!claim) return latest;
      if (claim.action !== 'claim' || claim.previous_receipt_sha256 !== previousDigest
        || (previous && !allowsNewReview(previous, claim))) fail('record_invalid');
      const decision = readRecord(target.decision, validate);
      if (!decision) return verdict('in_progress', claim);
      if (decision.action !== 'complete' || !matchesClaim(decision, claim)) fail('record_invalid');
      latest = verdict('decided', claim, decision);
    }
    if (directoryExists(slot(context, latest.receipt_sha256).claim)) fail('record_invalid');
    return latest;
  }

  function read(context) {
    const recorded = candidateTime(context);
    const time = now();
    verifyParents();
    return current(context, value => validateForCandidate(value, context, recorded, time));
  }

  function confirmOwnedClaim(context, exactDigest) {
    const latest = read(context);
    if (latest?.state !== 'in_progress' || latest.claim.receipt_sha256 !== exactDigest) return null;
    // A Worker can sync the verified directories through read-only descriptors.
    // This also closes the registrar's rename-to-sync window after all replies are lost.
    syncDirectory(root);
    syncDirectory(path.dirname(root));
    const confirmed = read(context);
    return confirmed?.state === 'in_progress' && confirmed.claim.receipt_sha256 === exactDigest ? confirmed : null;
  }

  function accept(envelope, context, materials, reviewer) {
    if (getuid() !== ownerUid) fail('unauthorized');
    const recorded = candidateTime(context);
    const time = now();
    const validate = value => validateForCandidate(value, context, recorded, time);
    const submitted = validate(verifyStageDecisionEnvelope(envelope, publicKey));
    if (submitted.reviewer !== reviewer) fail('reviewer_invalid');
    if (!validMaterials(materials) || !orderedSubset(materials.map(row => row.criterion), context.acceptance)
      || !(submitted.action === 'complete' ? includesMaterials(submitted.materials, materials)
        : isDeepStrictEqual(submitted.materials, materials))) fail('materials_mismatch');
    verifyParents();
    const latest = current(context, validate);

    // Replaying after an interrupted rename must also make the winning receipt durable.
    const confirmStorage = () => {
      syncDirectory(root);
      syncDirectory(path.dirname(root));
    };
    const confirmedClaim = claim => {
      confirmStorage();
      return verdict('claimed', claim);
    };

    if (submitted.action === 'complete') {
      if (!latest || !matchesClaim(submitted, latest.claim)) fail('claim_mismatch');
      if (!latest.decision) put(slot(context, submitted.previous_receipt_sha256).decision, envelope);
      const decided = current(context, validate);
      if (decided?.decision?.receipt_sha256 !== submitted.receipt_sha256) fail('conflict');
      confirmStorage();
      return decided;
    }

    if (latest?.claim.reviewer !== undefined && latest.claim.reviewer !== reviewer) fail('reviewer_invalid');
    if (latest && isDeepStrictEqual(latest.claim.materials, materials)) {
      if (latest.claim.previous_receipt_sha256 !== submitted.previous_receipt_sha256) fail('predecessor_mismatch');
      if (latest.decision) return latest;
      if (latest.claim.receipt_sha256 === submitted.receipt_sha256) return confirmedClaim(latest.claim);
      if (latest.claim.claim_id === submitted.claim_id) fail('conflict');
      return latest;
    }
    if (latest?.state === 'in_progress') fail('in_progress');
    const previous = latest?.decision ?? null;
    if (submitted.previous_receipt_sha256 !== (previous?.receipt_sha256 ?? null)) fail('predecessor_mismatch');
    if (previous && !allowsNewReview(previous, submitted)) fail('materials_changed');

    if (!directoryExists(root)) installDirectory(root);
    const target = slot(context, submitted.previous_receipt_sha256);
    put(target.claim, envelope);
    const currentClaim = readRecord(target.claim, validate);
    const currentDecision = readRecord(target.decision, validate);
    if (currentDecision) return current(context, validate);
    if (currentClaim.receipt_sha256 === submitted.receipt_sha256) return confirmedClaim(currentClaim);
    if (currentClaim.claim_id === submitted.claim_id) fail('conflict');
    if (!isDeepStrictEqual(currentClaim.materials, materials)) fail('in_progress');
    return verdict('in_progress', currentClaim);
  }

  return Object.freeze({ read, accept, confirmOwnedClaim });
}
