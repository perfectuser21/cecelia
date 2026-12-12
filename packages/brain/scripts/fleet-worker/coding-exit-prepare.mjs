import { createHash, randomBytes } from 'node:crypto';
import { codingExitCriteria } from './coding-exit-e2e-receipt.mjs';
import { createCodingExitProbe } from './coding-exit-signed-adapter.mjs';

// Only a protected launcher may supply verifier, its public key and offline probe.
// A caller-controlled verifier is not an authority and must never be wired here.
export async function prepareCodingExitEvidence({ identity, criteria, acceptance, qaRun, candidateRecordedAt }, { verifier, offline }) {
  if (!Array.isArray(acceptance) || !Array.isArray(criteria) || typeof offline !== 'function') throw Error('coding_exit_prepare_invalid');
  const matches = codingExitCriteria.filter(item => acceptance.includes(item));
  if (!matches.length) return offline;
  if (identity?.repo !== 'perfectuser21/cecelia' || matches.length !== codingExitCriteria.length
    || codingExitCriteria.some(item => criteria.filter(entry => entry?.criterion === item).length !== 1)
    || typeof verifier?.run !== 'function') throw Error('coding_exit_prepare_invalid');
  const challenge_sha256 = createHash('sha256').update(randomBytes(32)).digest('hex');
  const expectedIdentity = Object.freeze({ ...identity, qa_run_id:qaRun, challenge_sha256 });
  const response = await verifier.run(Object.freeze({ identity:expectedIdentity, candidateRecordedAt }));
  return createCodingExitProbe({ envelopes:response?.envelopes, expectedIdentity, publicKey:verifier.publicKey,
    candidateRecordedAt, offline });
}
