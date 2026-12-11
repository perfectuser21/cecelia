import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { liveAgentsReceiptSchema, readLiveAgentsReceipt } from './poteto-qa-live-agents-receipt.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const foreign = generateKeyPairSync('ed25519');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const identity = {
  repo: 'perfectuser21/cecelia', pr: 7231,
  task_id: '3a384836-b48f-436e-a8b1-b4fc89d7b358',
  qa_run_id: '5e825968-1439-86c3-b309-0ff11f10783a',
  base: 'a'.repeat(40), head: 'b'.repeat(40),
  criterion_sha256: sha256('真实 OpenAI 调用'),
  challenge_sha256: sha256('BRAIN_AGENT_aaf290367910ae20'),
};
const context = {
  identity, publicKey, candidateRecordedAt: '2026-12-11T02:00:00.000Z',
  now: () => Date.parse('2026-12-11T02:07:00.000Z'),
};
const upstream = {
  response_sha256: identity.challenge_sha256,
  session_id_sha256: sha256('fixture_session'), cleanup_status: 'deleted',
};
const receipt = {
  ...identity, schema_version: liveAgentsReceiptSchema, issued_at: '2026-12-11T02:01:00.000Z',
  base_observation: { revision: identity.base, http_status: 404 },
  candidate_observation: { revision: identity.head, http_status: 200, provider: 'openai-agents-api', ...upstream },
  upstream_observation: upstream,
};

function seal(value = receipt, key = privateKey, bytes = Buffer.from(JSON.stringify(value))) {
  return { body: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') };
}

it('验证独立签名并返回绑定到候选、上游观察和挑战摘要的不可变证据', () => {
  const envelope = seal();
  const verified = readLiveAgentsReceipt(envelope, context);
  expect(verified).toEqual({ ...receipt, receipt_sha256: sha256(Buffer.from(envelope.body, 'base64url')) });
  expect(Object.isFrozen(verified)).toBe(true);
  expect(Object.isFrozen(verified.candidate_observation)).toBe(true);
  expect(Object.isFrozen(verified.upstream_observation)).toBe(true);
});

it('拒绝陌生签名、篡改、非规范编码及重叠字段', () => {
  expect(() => readLiveAgentsReceipt(seal(receipt, foreign.privateKey), context))
    .toThrow('poteto_qa_live_agents_signature_invalid');
  expect(() => readLiveAgentsReceipt({ ...seal(), body: seal({ ...receipt, pr: 7232 }).body }, context))
    .toThrow('poteto_qa_live_agents_signature_invalid');
  expect(() => readLiveAgentsReceipt({ ...seal(), signature: seal().signature + '=' }, context))
    .toThrow('poteto_qa_live_agents_envelope_invalid');
  const repeated = Buffer.from(JSON.stringify(receipt).replace('"pr":7231', '"pr":7231,"pr":7231'));
  expect(() => readLiveAgentsReceipt(seal(receipt, privateKey, repeated), context))
    .toThrow('poteto_qa_live_agents_envelope_invalid');
  expect(() => readLiveAgentsReceipt(seal(), { ...context, publicKey: privateKey }))
    .toThrow('poteto_qa_live_agents_context_invalid');
  expect(() => readLiveAgentsReceipt(seal(), { ...context, publicKey: { type: 'public', asymmetricKeyType: 'ed25519' } }))
    .toThrow('poteto_qa_live_agents_context_invalid');
});

it.each([
  ['repo', 'perfectuser21/other'], ['pr', 7232], ['task_id', '89766c2d-149d-4fcc-8ad8-ae5e01e54896'],
  ['base', 'c'.repeat(40)], ['head', 'd'.repeat(40)], ['qa_run_id', '89766c2d-149d-4fcc-8ad8-ae5e01e54896'],
  ['criterion_sha256', sha256('其他判据')], ['challenge_sha256', sha256('其他挑战')],
])('拒绝可信签名下不匹配的 %s', (field, value) => {
  expect(() => readLiveAgentsReceipt(seal({ ...receipt, [field]: value }), context))
    .toThrow('poteto_qa_live_agents_identity_mismatch');
});

it.each([
  ['2026-12-11T01:59:59.999Z', context.now],
  [receipt.issued_at, () => Date.parse('2026-12-11T02:16:00.000Z')],
  ['2026-12-11T02:07:00.001Z', context.now],
  ['2026-12-11T02:01:00Z', context.now],
])('拒绝超出候选和时间窗口的签发时间 %s', (issued_at, now) => {
  expect(() => readLiveAgentsReceipt(seal({ ...receipt, issued_at }), { ...context, now }))
    .toThrow('poteto_qa_live_agents_expired');
});

it.each([
  { base_observation: { ...receipt.base_observation, http_status: 503 } },
  { candidate_observation: { ...receipt.candidate_observation, revision: identity.base } },
  { candidate_observation: { ...receipt.candidate_observation, http_status: 401 } },
  { candidate_observation: { ...receipt.candidate_observation, provider: 'fixture' } },
  { candidate_observation: { ...receipt.candidate_observation, session_id_sha256: sha256('different session') } },
  { candidate_observation: { ...receipt.candidate_observation, cleanup_status: 'unconfirmed' } },
  { upstream_observation: { ...upstream, response_sha256: sha256('unexpected response') } },
  { upstream_observation: { ...upstream, cleanup_status: 'unconfirmed' } },
  { upstream_observation: { ...upstream, response_text: 'fixture raw output' } },
])('拒绝缺失业务事实或含额外数据的观察 %#', replacement => {
  expect(() => readLiveAgentsReceipt(seal({ ...receipt, ...replacement }), context))
    .toThrow('poteto_qa_live_agents_observation_mismatch');
});
