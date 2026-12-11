import { createHash, createPublicKey, KeyObject, randomBytes, sign } from 'node:crypto';
import { liveAgentsReceiptSchema, readLiveAgentsReceipt } from './poteto-qa-live-agents-receipt.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const tokenPattern = /^[\x21-\x7e]{1,512}$/u;
const loopbackOrigin = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u;
const fail = reason => { throw Error('poteto_qa_live_agents_' + reason); };

async function readJson(response) {
  if (!response.body) fail('response_invalid');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 32_768) fail('response_invalid');
      chunks.push(Buffer.from(value));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { fail('response_invalid'); }
  } finally {
    await reader.cancel();
  }
}

// Origins and beginUpstream are supplied by the protected runtime, independent of candidate input.
export async function issueLiveAgentsReceipt({ identity, candidateRecordedAt, baseOrigin, candidateOrigin,
  token, privateKey, beginUpstream, fetchImpl = fetch, now = Date.now }) {
  if (typeof baseOrigin !== 'string' || typeof candidateOrigin !== 'string' || baseOrigin === candidateOrigin
    || !loopbackOrigin.test(baseOrigin) || !loopbackOrigin.test(candidateOrigin)
    || typeof token !== 'string' || !tokenPattern.test(token)
    || !(privateKey instanceof KeyObject) || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519'
    || typeof beginUpstream !== 'function') fail('context_invalid');

  const challenge = 'BRAIN_AGENT_' + randomBytes(24).toString('hex');
  const prompt = 'Respond with exactly this text and nothing else: ' + challenge;
  const request = (origin, path, options, timeoutMs) => fetchImpl(new URL(path, origin), {
    ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  });
  const checkRevision = async (origin, expected) => {
    const response = await request(origin, '/api/brain/health', {}, 10_000);
    if (!response.ok) fail('runtime_unhealthy');
    const health = await readJson(response);
    if (health?.status !== 'healthy' || health.git_sha !== expected) fail('runtime_identity_mismatch');
  };
  const post = origin => request(origin, '/api/brain/llm-service/agents/run', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, timeout_ms: 120_000 }),
  }, 130_000);

  await checkRevision(baseOrigin, identity.base);
  const baseline = await post(baseOrigin);
  await baseline.body?.cancel();
  if (baseline.status !== 404) fail('baseline_entry_present');
  await checkRevision(baseOrigin, identity.base);

  await checkRevision(candidateOrigin, identity.head);
  const upstream = await beginUpstream({ challenge, prompt });
  try {
    const candidate = await post(candidateOrigin);
    if (candidate.status !== 200) {
      await candidate.body?.cancel();
      fail('candidate_call_failed');
    }
    const reply = await readJson(candidate);
    const data = reply?.data;
    if (reply?.success !== true || data?.text !== challenge
      || typeof data?.session_id !== 'string' || !data.session_id || data.session_id.length > 256) {
      fail('candidate_response_invalid');
    }
    const upstreamObservation = await upstream.read();
    await checkRevision(candidateOrigin, identity.head);

    const boundIdentity = { ...identity, challenge_sha256: digest(challenge) };
    const receipt = {
      ...boundIdentity, schema_version: liveAgentsReceiptSchema, issued_at: new Date(now()).toISOString(),
      base_observation: { revision: identity.base, http_status: baseline.status },
      candidate_observation: {
        revision: identity.head, http_status: candidate.status, provider: data.provider,
        response_sha256: digest(data.text), session_id_sha256: digest(data.session_id), cleanup_status: data.cleanup_status,
      },
      upstream_observation: upstreamObservation,
    };
    const bytes = Buffer.from(JSON.stringify(receipt));
    const envelope = { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
    readLiveAgentsReceipt(envelope, { identity: boundIdentity, publicKey: createPublicKey(privateKey), candidateRecordedAt, now });
    return envelope;
  } finally {
    await upstream.close();
  }
}
