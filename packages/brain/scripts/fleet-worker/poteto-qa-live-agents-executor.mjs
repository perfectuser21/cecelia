import { createHash, KeyObject, randomBytes } from 'node:crypto';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';
import { issueLiveAgentsReceipt } from './poteto-qa-live-agents-issuer.mjs';
import { liveAgentsCriterionDigest } from './poteto-qa-live-agents-probe.mjs';
import { createLiveAgentsUpstream } from './poteto-qa-live-agents-upstream.mjs';

const identityFields = ['repo', 'pr', 'task_id', 'base', 'head', 'qa_run_id', 'criterion_sha256'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[a-f0-9]{40}$/u;
const loopback = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u;
const issuerErrors = new Set([
  'poteto_qa_live_agents_response_invalid', 'poteto_qa_live_agents_runtime_unhealthy',
  'poteto_qa_live_agents_runtime_identity_mismatch', 'poteto_qa_live_agents_baseline_entry_present',
  'poteto_qa_live_agents_candidate_call_failed', 'poteto_qa_live_agents_candidate_response_invalid',
  'poteto_qa_live_agents_observation_unavailable', 'poteto_qa_live_agents_observation_mismatch',
]);

function fail(reason) {
  throw Error('poteto_qa_live_agents_executor_' + reason);
}

function exactFields(value, fields) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)));
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

export function assertLiveAgentsRequest(request, now = Date.now) {
  if (!exactFields(request, ['context', 'candidateRecordedAt'])) fail('request_invalid');
  const { context, candidateRecordedAt } = request;
  if (!exactFields(context, identityFields) || context.repo !== CECELIA_QA_REPO
    || !Number.isSafeInteger(context.pr) || context.pr < 1
    || !matches(uuid, context.task_id) || !matches(uuid, context.qa_run_id) || context.task_id === context.qa_run_id
    || !matches(revision, context.base) || !matches(revision, context.head) || context.base === context.head
    || context.criterion_sha256 !== liveAgentsCriterionDigest) fail('request_invalid');
  const recordedAt = typeof candidateRecordedAt === 'string' ? Date.parse(candidateRecordedAt) : NaN;
  const startedAt = now();
  if (!Number.isFinite(recordedAt) || new Date(recordedAt).toISOString() !== candidateRecordedAt
    || !Number.isSafeInteger(startedAt) || recordedAt > startedAt) fail('request_invalid');
}

// A trusted startRevision must clean up its own partial start if it throws before returning a stop handle.
export async function executeLiveAgentsVerification(request, { startRevision, runAgent, signingKey,
  model, fetchImpl = fetch, now = Date.now, beginProtectedUpstream } = {}) {
  if (typeof startRevision !== 'function' || typeof fetchImpl !== 'function' || typeof now !== 'function'
    || !(signingKey instanceof KeyObject) || signingKey.type !== 'private'
    || signingKey.asymmetricKeyType !== 'ed25519') fail('configuration_invalid');
  assertLiveAgentsRequest(request, now);
  const context = Object.freeze({ ...request.context });
  const { candidateRecordedAt } = request;
  const begin = beginProtectedUpstream ?? createLiveAgentsUpstream({ model, runAgent });
  if (typeof begin !== 'function') fail('configuration_invalid');
  const token = randomBytes(32).toString('hex');
  const stop = [];
  let upstream;
  let challengeDigest;
  const forwardUpstream = (url, options) => typeof upstream?.request === 'function'
    ? upstream.request(url, options)
    : new Response(null, { status: 403 });

  const start = async options => {
    let service;
    try { service = await startRevision(Object.freeze({ ...options, token, network: 'none' })); }
    catch { fail('start_failed'); }
    if (typeof service?.stop !== 'function') fail('service_invalid');
    stop.push(() => service.stop());
    const origin = typeof service.origin === 'string' && loopback.exec(service.origin);
    if (!origin || Number(origin[1]) > 65535 || service.revision !== options.revision) fail('service_invalid');
    return service.origin;
  };

  try {
    const baseOrigin = await start({ role: 'baseline', revision: context.base });
    const candidateOrigin = await start({ role: 'candidate', revision: context.head, model, forwardUpstream });
    if (baseOrigin === candidateOrigin) fail('service_invalid');

    let envelope;
    try {
      envelope = await issueLiveAgentsReceipt({
        identity: context, candidateRecordedAt, baseOrigin, candidateOrigin, token,
        privateKey: signingKey, fetchImpl, now, beginUpstream: async input => {
          upstream = await begin(input);
          challengeDigest = createHash('sha256').update(input.challenge).digest('hex');
          return upstream;
        },
      });
    } catch (error) {
      if (issuerErrors.has(error?.message)) throw Error(error.message);
      fail('issue_failed');
    }
    return Object.freeze({ envelope: Object.freeze(envelope), challengeDigest });
  } finally {
    const results = await Promise.allSettled(stop.map(async close => close()));
    if (results.some(result => result.status === 'rejected')) fail('cleanup_failed');
  }
}
