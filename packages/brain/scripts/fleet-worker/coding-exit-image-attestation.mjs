import { createHash, timingSafeEqual, verify } from 'node:crypto';

const schema = 'coding-exit-qa-build-attestation/v1';
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fields = [
  'schema_version', 'repository', 'task_id', 'pr_number', 'qa_run_id',
  'base_revision', 'candidate_revision', 'role', 'revision', 'source_archive_sha256',
  'dependency_sha256', 'builder_sha256', 'platform', 'image_digest', 'challenge_sha256',
  'issued_at_ms', 'expires_at_ms',
];
const expectedFields = fields.filter(key => !['schema_version', 'revision', 'issued_at_ms', 'expires_at_ms'].includes(key));
const fail = () => { throw Error('coding_exit_attestation_invalid'); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...names].sort().join(',');

// This verifier must be called only with protected, independently measured inputs.
// The caller owns Git archive/image measurement, protected key loading and durable
// atomic challenge consumption; neither signed text nor an HTTP caller proves these.
export async function verifyCodingExitBuildAttestation({ envelope, publicKey, publicKeySha256,
  expected, consume, now = Date.now } = {}) {
  if (!exact(envelope, ['body', 'signature']) || typeof envelope.body !== 'string'
    || !/^[A-Za-z0-9_-]+$/.test(envelope.body) || envelope.body.length > 12000
    || !/^[A-Za-z0-9_-]{86}$/.test(envelope.signature ?? '')
    || publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519'
    || !hex64.test(publicKeySha256 ?? '') || typeof consume !== 'function' || typeof now !== 'function'
    || !exact(expected, expectedFields)) fail();
  let actualKeyHash;
  try { actualKeyHash = hash(publicKey.export({ type: 'spki', format: 'der' })); } catch { fail(); }
  if (!timingSafeEqual(Buffer.from(actualKeyHash, 'hex'), Buffer.from(publicKeySha256, 'hex'))) fail();
  const bytes = Buffer.from(envelope.body, 'base64url');
  if (bytes.length > 8192 || bytes.toString('base64url') !== envelope.body) fail();
  const signature = Buffer.from(envelope.signature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== envelope.signature
    || !verify(null, bytes, publicKey, signature)) fail();
  let body;
  try { body = JSON.parse(bytes.toString('utf8')); } catch { fail(); }
  if (!exact(body, fields) || JSON.stringify(body) !== bytes.toString('utf8')
    || body.schema_version !== schema || body.repository !== 'perfectuser21/cecelia'
    || !uuid.test(body.task_id ?? '') || !uuid.test(body.qa_run_id ?? '') || body.task_id === body.qa_run_id
    || !Number.isSafeInteger(body.pr_number) || body.pr_number < 1
    || !hex40.test(body.base_revision ?? '') || !hex40.test(body.candidate_revision ?? '')
    || body.base_revision === body.candidate_revision || !['baseline', 'candidate'].includes(body.role)
    || body.revision !== (body.role === 'baseline' ? body.base_revision : body.candidate_revision)
    || !hex64.test(body.source_archive_sha256 ?? '') || !hex64.test(body.dependency_sha256 ?? '')
    || !hex64.test(body.builder_sha256 ?? '') || !hex64.test(body.challenge_sha256 ?? '')
    || !/^linux\/(arm64|amd64)$/.test(body.platform ?? '')
    || !/^sha256:[a-f0-9]{64}$/.test(body.image_digest ?? '')
    || !Number.isSafeInteger(body.issued_at_ms) || body.issued_at_ms < 0 || !Number.isSafeInteger(body.expires_at_ms)
    || !expectedFields.every(key => body[key] === expected[key])) fail();
  let time;
  try { time = now(); } catch { fail(); }
  if (!Number.isSafeInteger(time) || body.issued_at_ms > time || body.expires_at_ms <= time
    || body.expires_at_ms <= body.issued_at_ms || body.expires_at_ms - body.issued_at_ms > 900000) fail();
  const replayKey = hash(Buffer.from(JSON.stringify([body.qa_run_id, body.role, body.challenge_sha256])));
  let consumed;
  try { consumed = await consume(replayKey); } catch { fail(); }
  if (consumed !== true) throw Error('coding_exit_attestation_replayed');
  return Object.freeze({ ...body });
}
