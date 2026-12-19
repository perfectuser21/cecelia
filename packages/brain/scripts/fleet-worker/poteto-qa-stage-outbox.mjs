import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stageDecisionJournalSchema, verifyStageDecisionEnvelope } from './poteto-qa-stage-decision.mjs';

export const POTETO_QA_STAGE_OUTBOX_ROOT = '/usr/local/var/cecelia/poteto-qa-stage-outbox';
const identityFields = ['task_id', 'repo', 'pr', 'base', 'head', 'criteria_sha256'];
const claimFields = [...identityFields, 'schema_version', 'development_actor', 'development_run_id',
  'reviewer', 'claim_id', 'previous_receipt_sha256', 'materials'];
const maxSize = 384 * 1024 + 128;
const digest = value => createHash('sha256').update(value).digest('hex');
const fail = reason => { throw Error('poteto_qa_stage_outbox_' + reason); };
const fileName = 'completion.json';

function statIfPresent(target) {
  try { return fs.lstatSync(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function outboxKey(context, claim) {
  const { receipt_sha256: signedClaimDigest, ...signedClaim } = claim ?? {};
  // The caller supplies the current verified claim from the protected registrar journal.
  if (signedClaim.action !== 'claim' || signedClaim.schema_version !== stageDecisionJournalSchema
    || signedClaimDigest !== digest(JSON.stringify(signedClaim))
    || !identityFields.every(key => signedClaim[key] === context?.identity?.[key])
    || signedClaim.development_actor !== context?.developmentActor
    || signedClaim.development_run_id !== context?.developmentRunId
    || !Number.isFinite(Date.parse(signedClaim.issued_at))) fail('claim_mismatch');
  return digest(JSON.stringify([stageDecisionJournalSchema, ...identityFields.map(key => signedClaim[key]), signedClaimDigest]));
}

function verifyCompletion(envelope, claim, publicKey) {
  const completion = verifyStageDecisionEnvelope(envelope, publicKey);
  if (completion.action !== 'complete' || !claimFields.every(key => isDeepStrictEqual(completion[key], claim[key]))
    || Date.parse(completion.issued_at) < Date.parse(claim.issued_at)) fail('claim_mismatch');
  return { envelope: { body: envelope.body, signature: envelope.signature }, receipt_sha256: completion.receipt_sha256 };
}

export function createStageDecisionOutbox({ root = POTETO_QA_STAGE_OUTBOX_ROOT, publicKey,
  reviewerUid = process.getuid(), protectParents = true, getuid = process.getuid } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || path.dirname(root) === root
    || !Number.isSafeInteger(reviewerUid) || reviewerUid < 0) fail('configuration_invalid');

  function roleDirectory(target, state) {
    return !!state?.isDirectory() && state.uid === reviewerUid && (state.mode & 0o7777) === 0o700
      && fs.realpathSync(target) === target;
  }

  function ready() {
    if (reviewerUid !== getuid() || !roleDirectory(root, statIfPresent(root))) fail('not_ready');
    if (protectParents) {
      for (let ancestor = path.dirname(root); ; ancestor = path.dirname(ancestor)) {
        const state = statIfPresent(ancestor);
        if (!state?.isDirectory() || state.uid !== 0 || (state.mode & 0o022) !== 0
          || fs.realpathSync(ancestor) !== ancestor) fail('path_unprotected');
        if (ancestor === path.dirname(ancestor)) break;
      }
    }
    return true;
  }

  function readRecord(target, claim) {
    const directory = statIfPresent(target);
    if (!directory) return null;
    if (!roleDirectory(target, directory)) fail('record_unprotected');
    const file = path.join(target, fileName);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const state = fs.fstatSync(fd);
      const protectedFile = value => !!value?.isFile() && value.nlink === 1 && value.uid === reviewerUid
        && (value.mode & 0o7777) === 0o600 && value.size > 0 && value.size <= maxSize;
      if (!protectedFile(state)) fail('record_unprotected');
      const bytes = Buffer.alloc(state.size + 1);
      let read = 0;
      while (read < bytes.length) {
        const size = fs.readSync(fd, bytes, read, bytes.length - read);
        if (!size) break;
        read += size;
      }
      const current = statIfPresent(file);
      if (read !== state.size || !protectedFile(current) || current.size !== state.size
        || current.dev !== state.dev || current.ino !== state.ino) fail('record_unprotected');
      return verifyCompletion(JSON.parse(bytes.subarray(0, read).toString('utf8')), claim, publicKey);
    } catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ELOOP'].includes(error.code)) fail('record_invalid');
      throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  function read(context, claim) {
    ready();
    const stored = readRecord(path.join(root, outboxKey(context, claim)), claim);
    if (stored) syncDirectory(root);
    return stored;
  }

  function save(context, claim, envelope) {
    ready();
    const target = path.join(root, outboxKey(context, claim));
    const submitted = verifyCompletion(envelope, claim, publicKey);
    if (!statIfPresent(target)) {
      const temporary = fs.mkdtempSync(path.join(root, '.complete-'));
      try {
        const fd = fs.openSync(path.join(temporary, fileName), 'wx', 0o600);
        try {
          fs.fchmodSync(fd, 0o600);
          fs.writeFileSync(fd, JSON.stringify(submitted.envelope) + '\n');
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        syncDirectory(temporary);
        try { fs.renameSync(temporary, target); }
        catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
      } finally { fs.rmSync(temporary, { force: true, recursive: true }); }
    }
    const stored = readRecord(target, claim);
    if (!isDeepStrictEqual(stored, submitted)) fail('conflict');
    syncDirectory(root);
    return stored;
  }

  return Object.freeze({ ready, save, read });
}
