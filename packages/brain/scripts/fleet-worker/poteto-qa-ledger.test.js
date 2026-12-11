import { expect, it, vi } from 'vitest';
import { runManagedPotetoQa } from './poteto-qa-ledger.mjs';
import { liveAgentsCriterion } from './poteto-qa-live-agents-probe.mjs';
import { issuePotetoQa } from './poteto-qa-issuer.mjs';

vi.mock('./poteto-qa-issuer.mjs', async importOriginal => ({
  ...await importOriginal(),
  issuePotetoQa: vi.fn(),
}));
vi.mock('./poteto-qa-codex.mjs', () => ({ createPotetoQaRunRevision: vi.fn(() => vi.fn()) }));

it('限定授权撤回后不能调用真实上游或写入独立验收凭证', async () => {
  const authorize = vi.fn(() => { throw Error('scope revoked'); });
  const run = vi.fn();
  const fetchFn = vi.fn();
  issuePotetoQa.mockImplementation((_job, host) => host);
  const host = runManagedPotetoQa({}, {
    codex: { actor: 'independent', readIsolatedEvidence: vi.fn() },
    ledger: { brainUrl: 'http://127.0.0.1:5221', brainToken: 'fixture',
      githubToken: 'fixture', fetchFn },
    signingKey: {}, authorize, liveAgentsVerifier: { run },
  });
  await expect(host.prepareRunRevision({
    identity: { repo: 'perfectuser21/cecelia' },
    criteria: [{ criterion: liveAgentsCriterion }],
    acceptance: [liveAgentsCriterion],
    qaRun: 'fixture', candidateRecordedAt: 'fixture',
  })).rejects.toThrow('scope revoked');
  expect(run).not.toHaveBeenCalled();
  expect(() => host.writeProof({})).toThrow('scope revoked');
  expect(fetchFn).not.toHaveBeenCalled();
});
