import { createHash, createPublicKey, KeyObject, sign, verify } from 'node:crypto';

export const codingExitReceiptSchema = 'poteto-qa-coding-exit-receipt/v1';
const hash = value => createHash('sha256').update(value).digest('hex');
export const codingExitCriteria = Object.freeze([
  '绑定任务和运行的已签名退出回执才可回收',
  '运行中或身份不符时不得回收',
]);
const criterionDigests = new Set(codingExitCriteria.map(hash));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const base64url = /^[A-Za-z0-9_-]+$/u;
const identityKeys = ['repo', 'pr', 'task_id', 'base', 'head', 'qa_run_id', 'criterion_sha256', 'challenge_sha256'];
const observationKeys = ['revision', 'job_available', 'worker', 'positive', 'running', 'bad_signature', 'wrong_run'];
const resultKeys = ['task_status', 'run_status', 'event_count', 'exit_code', 'inspect_count', 'launch_count'];
const maxAgeMs = 15 * 60 * 1000;

const fail = reason => { throw Error('poteto_qa_coding_exit_' + reason); };
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const exact = (value, keys) => Boolean(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));

function validIdentity(identity) {
  return exact(identity, identityKeys) && identity.repo === 'perfectuser21/cecelia'
    && Number.isSafeInteger(identity.pr) && identity.pr > 0
    && matches(uuid, identity.task_id) && matches(uuid, identity.qa_run_id) && identity.task_id !== identity.qa_run_id
    && matches(revision, identity.base) && matches(revision, identity.head) && identity.base !== identity.head
    && matches(digest, identity.criterion_sha256) && criterionDigests.has(identity.criterion_sha256)
    && matches(digest, identity.challenge_sha256);
}

function timestamp(value, candidate = false) {
  if (typeof value !== 'string') return NaN;
  if (!candidate) {
    const time = Date.parse(value);
    return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/u.exec(value);
  if (!match) return NaN;
  const fraction = (match[2] ?? '').padEnd(6, '0');
  const ms = timestamp(match[1] + '.' + fraction.slice(0, 3) + 'Z');
  return ms + Number(Number(fraction.slice(3)) > 0);
}

function scenario(value, failed, candidate) {
  return exact(value, resultKeys)
    && value.task_status === (failed ? 'failed' : 'in_progress')
    && value.run_status === (failed ? 'failed' : 'running')
    && value.event_count === (failed ? 1 : 0)
    && value.exit_code === (failed ? 1 : null)
    && value.inspect_count === (candidate ? 1 : 0) && value.launch_count === 0;
}

function observation(value, expectedRevision, candidate) {
  if (!exact(value, observationKeys) || value.revision !== expectedRevision || value.job_available !== candidate
    || !exact(value.worker, ['status', 'exit_code', 'receipt_sha256'])
    || value.worker.status !== 'exited' || value.worker.exit_code !== 1
    || !matches(digest, value.worker.receipt_sha256)
    || !scenario(value.positive, candidate, candidate)) return false;
  return ['running', 'bad_signature', 'wrong_run'].every(name => scenario(value[name], false, candidate));
}

function validateTimes(issuedAt, candidateRecordedAt, now) {
  const issued = timestamp(issuedAt);
  const recorded = timestamp(candidateRecordedAt, true);
  if (!Number.isSafeInteger(now) || !Number.isFinite(issued) || !Number.isFinite(recorded)
    || recorded > issued || issued > now || now - issued >= maxAgeMs) fail('expired');
}

// Inputs must come from the protected isolated executor, never from the candidate or a user request.
export function issueCodingExitReceipt({ identity, base_observation, candidate_observation,
  candidateRecordedAt, now = Date.now } = {}, privateKey) {
  if (!validIdentity(identity) || !(privateKey instanceof KeyObject)
    || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519'
    || typeof now !== 'function') fail('configuration_invalid');
  const time = now();
  if (!Number.isSafeInteger(time)) fail('configuration_invalid');
  const issued_at = new Date(time).toISOString();
  validateTimes(issued_at, candidateRecordedAt, time);
  if (!observation(base_observation, identity.base, false)
    || !observation(candidate_observation, identity.head, true)) fail('observation_invalid');
  const receipt = { ...identity, schema_version: codingExitReceiptSchema, issued_at, base_observation, candidate_observation };
  const bytes = Buffer.from(JSON.stringify(receipt));
  const envelope = { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  readCodingExitReceipt(envelope, { identity, publicKey: createPublicKey(privateKey), candidateRecordedAt, now: () => time });
  return envelope;
}

export function readCodingExitReceipt(envelope, { identity, publicKey, candidateRecordedAt, now = Date.now } = {}) {
  if (!validIdentity(identity) || !(publicKey instanceof KeyObject)
    || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519' || typeof now !== 'function'
    || !exact(envelope, ['body', 'signature']) || !matches(base64url, envelope.body)
    || envelope.body.length > 8192 || !matches(base64url, envelope.signature) || envelope.signature.length !== 86) fail('envelope_invalid');
  const bytes = Buffer.from(envelope.body, 'base64url'), signature = Buffer.from(envelope.signature, 'base64url');
  if (bytes.toString('base64url') !== envelope.body || signature.toString('base64url') !== envelope.signature
    || !verify(null, bytes, publicKey, signature)) fail('signature_invalid');
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); } catch { fail('envelope_invalid'); }
  if (!Buffer.from(JSON.stringify(receipt)).equals(bytes)
    || !exact(receipt, [...identityKeys, 'schema_version', 'issued_at', 'base_observation', 'candidate_observation'])
    || receipt.schema_version !== codingExitReceiptSchema
    || !identityKeys.every(key => receipt[key] === identity[key])) fail('identity_mismatch');
  validateTimes(receipt.issued_at, candidateRecordedAt, now());
  if (!observation(receipt.base_observation, identity.base, false)
    || !observation(receipt.candidate_observation, identity.head, true)) fail('observation_invalid');
  for (const item of [receipt.base_observation, receipt.candidate_observation]) {
    for (const key of ['worker', 'positive', 'running', 'bad_signature', 'wrong_run']) Object.freeze(item[key]);
    Object.freeze(item);
  }
  return Object.freeze({ ...receipt, receipt_sha256: hash(bytes) });
}
