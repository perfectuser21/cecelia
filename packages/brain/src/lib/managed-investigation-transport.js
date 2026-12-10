import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { endpointValid } from '../execution-directory/directory.js';
import { workerBridgeUrlFor } from '../machine-registry.js';

export const investigationTransport = 'fleet-investigation/v1';
const limit = 4 * 1024 * 1024;
const unknown = () => Error('native_agent_transport_unconfirmed');

export async function callManagedInvestigation(host, request, {
  resolveWorker = workerBridgeUrlFor, token = process.env.KERNEL_FLEET_BRIDGE_TOKEN,
  fetchFn = globalThis.fetch, timeoutMs = 20000,
} = {}) {
  const endpoint = resolveWorker(host.machine_id);
  if (host.machine_id !== 'us-mac-m4' || !/^[a-f0-9]{64}$/.test(host.bundle_sha256)
    || !endpointValid(endpoint) || typeof token !== 'string' || token.length < 32) throw unknown();
  const challenge = randomUUID();
  try {
    const response = await fetchFn(new URL('/coding/investigation/native', endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ bundle_sha256: host.bundle_sha256, challenge, request }),
    });
    if (!response.ok) throw unknown();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > limit) throw unknown();
      chunks.push(chunk);
    }
    const { evidence, signature } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (evidence?.challenge !== challenge || evidence.bundle_sha256 !== host.bundle_sha256
      || evidence.action !== request.action || !/^[a-f0-9]{64}$/.test(signature ?? '')) throw unknown();
    const expected = createHmac('sha256', token).update(JSON.stringify(evidence)).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw unknown();
    return evidence.receipt;
  } catch { throw unknown(); }
}
