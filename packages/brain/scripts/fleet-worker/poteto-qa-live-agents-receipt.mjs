import { createHash, KeyObject, verify } from 'node:crypto';

export const liveAgentsReceiptSchema = 'poteto-qa-live-agents-receipt/v1';

const repository = 'perfectuser21/cecelia';
const identityFields = ['repo', 'pr', 'task_id', 'base', 'head', 'qa_run_id', 'criterion_sha256', 'challenge_sha256'];
const receiptFields = [...identityFields, 'schema_version', 'issued_at', 'base_observation',
  'candidate_observation', 'upstream_observation'];
const upstreamFields = ['response_sha256', 'session_id_sha256', 'cleanup_status'];
const candidateFields = [...upstreamFields, 'revision', 'http_status', 'provider'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const base64url = /^[A-Za-z0-9_-]+$/u;
const maxBodyLength = 4096;
const maxAgeMs = 15 * 60 * 1000;

function fail(reason) {
  throw new Error('poteto_qa_live_agents_' + reason);
}

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

function validIdentity(value) {
  return value?.repo === repository && Number.isSafeInteger(value.pr) && value.pr > 0
    && matches(uuid, value.task_id) && matches(uuid, value.qa_run_id) && value.task_id !== value.qa_run_id
    && matches(revision, value.base) && matches(revision, value.head) && value.base !== value.head
    && matches(digest, value.criterion_sha256) && matches(digest, value.challenge_sha256);
}

function parseTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : NaN;
}

export function parseLiveAgentsCandidateTime(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/u.exec(value);
  if (!match) return NaN;
  const fraction = (match[2] ?? '').padEnd(6, '0');
  return parseTimestamp(match[1] + '.' + fraction.slice(0, 3) + 'Z') + Number(Number(fraction.slice(3)) > 0);
}

function authenticatedBody(envelope, publicKey) {
  if (!exactFields(envelope, ['body', 'signature']) || !matches(base64url, envelope.body)
    || envelope.body.length > maxBodyLength || !matches(base64url, envelope.signature)
    || envelope.signature.length !== 86) fail('envelope_invalid');
  const bytes = Buffer.from(envelope.body, 'base64url');
  const signature = Buffer.from(envelope.signature, 'base64url');
  if (bytes.toString('base64url') !== envelope.body || signature.toString('base64url') !== envelope.signature) {
    fail('envelope_invalid');
  }
  if (!verify(null, bytes, publicKey, signature)) fail('signature_invalid');
  return bytes;
}

function validateObservations({ base, head, challenge_sha256, base_observation: baseline,
  candidate_observation: candidate, upstream_observation: upstream }) {
  if (!exactFields(baseline, ['revision', 'http_status']) || baseline.revision !== base
    || baseline.http_status !== 404 || !exactFields(candidate, candidateFields)
    || candidate.revision !== head || candidate.http_status !== 200 || candidate.provider !== 'openai-agents-api'
    || !exactFields(upstream, upstreamFields) || upstream.response_sha256 !== challenge_sha256
    || !matches(digest, upstream.session_id_sha256) || upstream.cleanup_status !== 'deleted'
    || !upstreamFields.every(field => candidate[field] === upstream[field])) fail('observation_mismatch');
}

// identity 和 publicKey 由受保护的执行上下文提供，不能从候选或待验证回执读出。
export function readLiveAgentsReceipt(envelope, { identity, publicKey, candidateRecordedAt, now = Date.now } = {}) {
  if (!exactFields(identity, identityFields) || !validIdentity(identity)
    || !(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519'
    || typeof now !== 'function') fail('context_invalid');
  const bytes = authenticatedBody(envelope, publicKey);
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); }
  catch { fail('envelope_invalid'); }
  if (!Buffer.from(JSON.stringify(receipt)).equals(bytes)) fail('envelope_invalid');
  if (!exactFields(receipt, receiptFields) || receipt.schema_version !== liveAgentsReceiptSchema
    || !identityFields.every(field => receipt[field] === identity[field])) fail('identity_mismatch');

  const observedAt = now();
  const recordedAt = parseLiveAgentsCandidateTime(candidateRecordedAt);
  const issuedAt = parseTimestamp(receipt.issued_at);
  if (!Number.isSafeInteger(observedAt) || !Number.isFinite(recordedAt) || !Number.isFinite(issuedAt)
    || recordedAt > issuedAt || issuedAt > observedAt || observedAt - issuedAt >= maxAgeMs) fail('expired');
  validateObservations(receipt);
  Object.freeze(receipt.base_observation);
  Object.freeze(receipt.candidate_observation);
  Object.freeze(receipt.upstream_observation);
  return Object.freeze({ ...receipt, receipt_sha256: createHash('sha256').update(bytes).digest('hex') });
}
