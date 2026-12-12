import { createHash } from 'node:crypto';
import { codingExitCriteria, readCodingExitReceipt } from './coding-exit-e2e-receipt.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const keys = ['repo', 'task_id', 'candidate_revision', 'qa_run_id', 'stdin_sha256'];
const fail = () => { throw Error('coding_exit_probe_binding_invalid'); };

export function createCodingExitProbe({ envelopes, expectedIdentity, publicKey, candidateRecordedAt, now, offline }) {
  const identityKeys = ['repo','pr','task_id','base','head','qa_run_id','challenge_sha256'];
  if (!Array.isArray(envelopes) || envelopes.length !== codingExitCriteria.length || typeof offline !== 'function'
    || !expectedIdentity || Object.keys(expectedIdentity).length !== identityKeys.length
    || !identityKeys.every(key => Object.hasOwn(expectedIdentity,key))) fail();
  const expected = Object.freeze({ ...expectedIdentity });
  const frozenEnvelopes = structuredClone(envelopes);
  const readReceipts = () => codingExitCriteria.map(criterion => {
    const matches = frozenEnvelopes.filter(entry => entry?.identity?.criterion_sha256 === hash(criterion));
    if (matches.length !== 1) fail();
    return readCodingExitReceipt(matches[0].envelope, {
      identity:{ ...expected, criterion_sha256:hash(criterion) }, publicKey, candidateRecordedAt, now,
    });
  });
  readReceipts();
  return async input => {
    const receipts = readReceipts();
    const first = receipts[0];
    if (input?.repo !== first.repo || input.task_id !== first.task_id || input.candidate_revision !== first.head
      || input.qa_run_id !== first.qa_run_id || ![first.base,first.head].includes(input.revision)
      || !/^[a-f0-9]{64}$/.test(input.stdin_sha256 ?? '') || !Array.isArray(input.criteria)
      || !input.criteria.every(item => typeof item?.criterion === 'string' && item.criterion.length > 0)
      || new Set(input.criteria.map(item => item?.criterion)).size !== input.criteria.length) fail();
    const required = input.criteria.filter(({ criterion }) => !codingExitCriteria.includes(criterion));
    let other = [];
    if (required.length) {
      const observed = await offline({ ...input, criteria:required });
      if (!observed || !keys.every(key => observed[key] === input[key]) || observed.revision !== input.revision
        || !Array.isArray(observed.observations) || observed.observations.length !== required.length
        || !observed.observations.every((item, i) => item.criterion === required[i].criterion)) fail();
      other = observed.observations;
    }
    let offset = 0;
    const observations = input.criteria.map(({ criterion }) => {
      const index = codingExitCriteria.indexOf(criterion);
      if (index < 0) return other[offset++];
      const receipt = receipts[index];
      const candidate = input.revision === first.head;
      const observed = candidate ? receipt.candidate_observation : receipt.base_observation;
      return { criterion, case_id:'coding-exit-signed', case_pin:{ kind:'sha256', value:receipt.receipt_sha256 },
        passed:index === 0 ? candidate : true, observation:candidate ? '候选调度与反例已核验' : '基线调度与反例已核验',
        bytes:Buffer.from(JSON.stringify({ receipt_sha256:receipt.receipt_sha256, ...observed })) };
    });
    return { ...Object.fromEntries(keys.map(key => [key,input[key]])), revision:input.revision, observations };
  };
}
