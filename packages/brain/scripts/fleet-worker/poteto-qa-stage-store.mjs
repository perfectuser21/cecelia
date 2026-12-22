import { hasMainReadback, mixedPlan } from './poteto-qa-mixed-plan.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isBoundProtectedCriterion } from './poteto-qa-cases.mjs';
import authority from './qa-author-contract.cjs';

export const stageReviewSchema = 'poteto-qa-stage-review/v1';
export const POTETO_QA_STAGE_ROOT = '/usr/local/var/cecelia/poteto-qa-stage-approvals';
export const POTETO_QA_STAGE_PUBLIC_KEY = '/usr/local/etc/cecelia/poteto-qa-review-public.pem';
const identityFields = ['task_id', 'repo', 'pr', 'base', 'head', 'criteria_sha256'];
const reviewFields = [...identityFields, 'schema_version', 'development_actor', 'development_run_id',
  'pending_criteria', 'review_thread_id', 'reviewer', 'issued_at'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const repo = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const revision = /^[a-f0-9]{40}$/u;
const checksum = /^[a-f0-9]{64}$/u;
const base64url = /^[A-Za-z0-9_-]+$/u;
const defaultMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
const maxBodyLength = 384 * 1024;
const workerGid = 450;
const fail = reason => { throw new Error('poteto_qa_stage_' + reason); };
const digest = value => createHash('sha256').update(value).digest('hex');
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const text = (value, max = 4096) => typeof value === 'string' && value.length > 0
  && value === value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= max;

function exactFields(value, expected) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function validIdentity(value) {
  return matches(uuid, value?.task_id) && matches(repo, value.repo)
    && Number.isSafeInteger(value.pr) && value.pr > 0
    && matches(revision, value.base) && matches(revision, value.head) && value.base !== value.head
    && matches(checksum, value.criteria_sha256);
}

function validCriteria(value) {
  return Array.isArray(value) && value.length <= 64 && value.every(item => text(item))
    && new Set(value).size === value.length;
}

function orderedSubset(items, universe) {
  const selected = new Set(items);
  const ordered = universe.filter(item => selected.has(item));
  return ordered.length === items.length && ordered.every((item, index) => item === items[index]);
}

function checkedContext({ identity, acceptance, stagePending, developmentActor, developmentRunId } = {}) {
  if (!validIdentity(identity) || !text(developmentActor, 256)
    || !(developmentRunId === null || matches(uuid, developmentRunId))
    || !validCriteria(acceptance) || authority.criteriaDigest(acceptance) !== identity.criteria_sha256
    || !validCriteria(stagePending) || !orderedSubset(stagePending, acceptance)) fail('context_invalid');
  return identity;
}

export function verifiedStageEnvelope(envelope, publicKey) {
  if (!exactFields(envelope, ['body', 'signature']) || typeof envelope.body !== 'string'
    || envelope.body.length > maxBodyLength || !matches(base64url, envelope.body)
    || !matches(base64url, envelope.signature) || envelope.signature.length !== 86) fail('envelope_invalid');
  const bytes = Buffer.from(envelope.body, 'base64url');
  const signature = Buffer.from(envelope.signature, 'base64url');
  if (bytes.toString('base64url') !== envelope.body || signature.toString('base64url') !== envelope.signature) {
    fail('envelope_invalid');
  }
  let key;
  try { key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey); }
  catch { fail('signature_invalid'); }
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, signature)) fail('signature_invalid');

  let review;
  try { review = JSON.parse(bytes.toString('utf8')); }
  catch { fail('envelope_invalid'); }
  if (!Buffer.from(JSON.stringify(review)).equals(bytes)) fail('envelope_invalid');
  if (!exactFields(review, review?.mixed_plan ? [...reviewFields, 'mixed_plan'] : reviewFields) || review.schema_version !== stageReviewSchema || !validIdentity(review)
    || !text(review.development_actor, 256)
    || !(review.development_run_id === null || matches(uuid, review.development_run_id))) fail('identity_mismatch');
  if (!matches(uuid, review.review_thread_id) || review.review_thread_id === review.task_id
    || review.review_thread_id === review.development_run_id || !text(review.reviewer, 256)
    || review.reviewer === review.development_actor) fail('reviewer_invalid');
  if (!validCriteria(review.pending_criteria) || !review.pending_criteria.length) fail('criteria_invalid');
  if (typeof review.issued_at !== 'string') fail('expired');
  const issued = Date.parse(review.issued_at);
  if (!Number.isFinite(issued) || new Date(issued).toISOString() !== review.issued_at) fail('expired');
  return { ...review, receipt_sha256: digest(bytes) };
}

export function readStageReview(envelope, context) {
  const identity = checkedContext(context);
  const { publicKey, acceptance, stagePending, developmentActor, developmentRunId, candidateRecordedAt,
    now = Date.now, maxAgeMs = defaultMaxAgeMs } = context;
  const review = verifiedStageEnvelope(envelope, publicKey);
  if (!identityFields.every(key => identity[key] === review[key]) || review.development_actor !== developmentActor
    || review.development_run_id !== developmentRunId) fail('identity_mismatch');
  const plan = mixedPlan(context);
  if ((hasMainReadback(context) && !plan) || !isDeepStrictEqual(review.mixed_plan, plan ?? undefined)) fail('plan_mismatch');
  const pending = review.pending_criteria;
  if (pending.length >= acceptance.length || !orderedSubset(pending, stagePending)
    || pending.some(criterion => isBoundProtectedCriterion(identity.repo, criterion))) fail('criteria_invalid');

  const checkedAt = now();
  const issued = Date.parse(review.issued_at);
  const recordedAt = typeof candidateRecordedAt === 'string' ? Date.parse(candidateRecordedAt) : candidateRecordedAt;
  if (!Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > defaultMaxAgeMs
    || issued > checkedAt || checkedAt - issued >= maxAgeMs
    || (candidateRecordedAt !== undefined && (!Number.isSafeInteger(recordedAt) || recordedAt > issued))) fail('expired');
  return review;
}

function metadata(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function createPotetoQaStageStore({ root, publicKey, getuid = process.getuid, ownerUid = 0,
  readerGid = workerGid, protectParents = true, now = Date.now, maxAgeMs = defaultMaxAgeMs } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || path.dirname(root) === root
    || !Number.isSafeInteger(ownerUid) || ownerUid < 0 || !Number.isSafeInteger(readerGid) || readerGid < 0) fail('configuration_invalid');

  function protectedDirectory(directory, managed) {
    const state = metadata(directory);
    if (state === null) return false;
    if (!state.isDirectory() || fs.realpathSync(directory) !== directory
      || (managed ? state.uid !== ownerUid || state.gid !== readerGid || (state.mode & 0o777) !== 0o750
        : ![0, ownerUid].includes(state.uid) || (state.mode & 0o022) !== 0)) fail('path_unprotected');
    return true;
  }

  function rootExists() {
    if (protectParents) {
      for (let parent = path.dirname(root); ; parent = path.dirname(parent)) {
        if (!protectedDirectory(parent, false)) fail('path_unprotected');
        if (parent === path.dirname(parent)) break;
      }
    }
    return protectedDirectory(root, true);
  }

  function ensureRoot() {
    if (rootExists()) return;
    const parent = path.dirname(root);
    const temporary = fs.mkdtempSync(path.join(parent, '.poteto-qa-stage-root-'));
    try {
      fs.chownSync(temporary, ownerUid, readerGid);
      fs.chmodSync(temporary, 0o750);
      syncDirectory(temporary);
      try { fs.renameSync(temporary, root); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !rootExists()) throw error;
      }
      syncDirectory(parent);
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }

  function recordDirectory(identity) {
    return path.join(root, digest(JSON.stringify([stageReviewSchema, ...identityFields.map(key => identity[key])])));
  }

  function readRecord(directory) {
    if (!rootExists() || !protectedDirectory(directory, true)) return null;
    let fd;
    try {
      fd = fs.openSync(path.join(directory, 'receipt.json'),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const state = fs.fstatSync(fd);
      if (!state.isFile() || state.nlink !== 1 || state.uid !== ownerUid || state.gid !== readerGid
        || (state.mode & 0o777) !== 0o640 || state.size <= 0 || state.size > maxBodyLength + 128) fail('record_invalid');
      const envelope = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!exactFields(envelope, ['body', 'signature'])) fail('record_invalid');
      return envelope;
    } catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ELOOP'].includes(error.code)) fail('record_invalid');
      throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  const verifyRecord = (envelope, context) => readStageReview(envelope, { ...context, publicKey, now, maxAgeMs });

  function read(context) {
    const identity = checkedContext(context);
    const envelope = readRecord(recordDirectory(identity));
    return envelope === null ? null : verifyRecord(envelope, context);
  }

  function register(envelope, context) {
    if (getuid() !== ownerUid) fail('unauthorized');
    const review = verifyRecord(envelope, context);
    const target = recordDirectory(context.identity);
    const replay = () => {
      const existing = readRecord(target);
      if (existing === null) return null;
      const verified = verifyRecord(existing, context);
      if (existing.body !== envelope.body || existing.signature !== envelope.signature) fail('conflict');
      return verified;
    };
    ensureRoot();
    const existing = replay();
    if (existing !== null) return existing;

    const temporary = fs.mkdtempSync(path.join(root, '.stage-'));
    try {
      const fd = fs.openSync(path.join(temporary, 'receipt.json'), 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ body: envelope.body, signature: envelope.signature }) + '\n');
        fs.fchownSync(fd, ownerUid, readerGid);
        fs.fchmodSync(fd, 0o640);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.chownSync(temporary, ownerUid, readerGid);
      fs.chmodSync(temporary, 0o750);
      syncDirectory(temporary);
      try { fs.renameSync(temporary, target); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        return replay() ?? fail('record_invalid');
      }
      syncDirectory(root);
      return replay() ?? fail('record_invalid');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }
  return { read, register };
}
