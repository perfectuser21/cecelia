import { createHash } from 'node:crypto';
import { readLiveAgentsReceipt } from './poteto-qa-live-agents-receipt.mjs';

export const liveAgentsCriterion = 'Brain 内部 HTTP 入口能用项目密钥启动真实 OpenAI Agent 并读回完成结果';
export const liveAgentsCriterionDigest = createHash('sha256').update(liveAgentsCriterion).digest('hex');
const caseId = 'cecelia-live-agents-http';
const fail = () => { throw Error('poteto_qa_live_agents_probe_binding_invalid'); };

// All options are supplied by the protected launcher, including the independently generated challenge digest.
export function createLiveAgentsProbe({ envelope, context, publicKey, challengeDigest, candidateRecordedAt, now, offline }) {
  if (context?.criterion_sha256 !== liveAgentsCriterionDigest || typeof offline !== 'function') fail();
  const receipt = readLiveAgentsReceipt(envelope, {
    identity: { ...context, challenge_sha256: challengeDigest }, publicKey, candidateRecordedAt, now,
  });
  const casePin = Object.freeze({ kind: 'sha256', value: receipt.receipt_sha256 });
  return async input => {
    const { repo, task_id, revision, candidate_revision, qa_run_id, stdin_sha256, criteria } = input;
    if (repo !== receipt.repo || task_id !== receipt.task_id || candidate_revision !== receipt.head
      || qa_run_id !== receipt.qa_run_id || (revision !== receipt.base && revision !== receipt.head)) fail();
    const required = criteria.filter(({ criterion }) => criterion !== liveAgentsCriterion);
    const liveCount = criteria.length - required.length;
    if (!liveCount) return offline(input);
    if (liveCount !== 1) fail();

    const isCandidate = revision === receipt.head;
    const observed = isCandidate ? receipt.candidate_observation : receipt.base_observation;
    const live = {
      criterion: liveAgentsCriterion, case_id: caseId, case_pin: casePin,
      passed: isCandidate, observation: 'HTTP ' + observed.http_status,
      bytes: Buffer.from(JSON.stringify({
        receipt_sha256: receipt.receipt_sha256, ...observed,
      })),
    };
    const binding = { repo, task_id, revision, candidate_revision, qa_run_id, stdin_sha256 };
    if (!required.length) return { ...binding, observations: [live] };
    const report = await offline({ ...input, criteria: required });
    if (!report || !Object.entries(binding).every(([key, value]) => report[key] === value)
      || !Array.isArray(report.observations) || report.observations.length !== required.length
      || !report.observations.every((item, index) => item?.criterion === required[index].criterion)) fail();
    let offset = 0;
    return { ...binding, observations: criteria.map(({ criterion }) => criterion === liveAgentsCriterion
      ? live : report.observations[offset++]) };
  };
}
