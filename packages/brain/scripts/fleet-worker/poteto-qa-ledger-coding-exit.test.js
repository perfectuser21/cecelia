import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocked=vi.hoisted(()=>({ issue:vi.fn(), createRun:vi.fn(), prepare:vi.fn() }));
vi.mock('./poteto-qa-issuer.mjs',()=>({issuePotetoQa:mocked.issue,issueToonflowPostMerge:vi.fn()}));
vi.mock('./poteto-qa-codex.mjs',()=>({createPotetoQaRunRevision:mocked.createRun}));
vi.mock('./coding-exit-prepare.mjs',()=>({prepareCodingExitEvidence:mocked.prepare}));
import { runManagedPotetoQa } from './poteto-qa-ledger.mjs';

describe('管理的 coding exit 验收接线',()=>{
  const offline=vi.fn(), baseRun=vi.fn(), protectedRun=vi.fn(), protectedProbe=vi.fn();
  const codex={actor:'independent',readIsolatedEvidence:offline};
  const ledger={brainUrl:'http://127.0.0.1:5221',brainToken:'token',githubToken:'token'};
  beforeEach(()=>{vi.clearAllMocks();mocked.createRun.mockReturnValueOnce(baseRun).mockReturnValue(protectedRun);});
  it('无专用 verifier 时保留现行验收',()=>{
    runManagedPotetoQa({pin:{}},{codex,ledger,signingKey:{}});
    expect(mocked.issue.mock.calls[0][1].prepareRunRevision).toBeUndefined();
    expect(mocked.issue.mock.calls[0][1].runRevision).toBe(baseRun);
  });
  it('专用 verifier 成功后才使用受保护观测',async()=>{
    const verifier={run:vi.fn()};
    mocked.prepare.mockResolvedValue(protectedProbe);
    runManagedPotetoQa({pin:{}},{codex,ledger,signingKey:{},codingExitVerifier:verifier});
    const context=Object.freeze({identity:{repo:'perfectuser21/cecelia'}});
    const run=await mocked.issue.mock.calls[0][1].prepareRunRevision(context);
    expect(mocked.prepare).toHaveBeenCalledWith(context,{verifier,offline});
    expect(mocked.createRun).toHaveBeenLastCalledWith({...codex,readIsolatedEvidence:protectedProbe});
    expect(run).toBe(protectedRun);
  });
  it('verifier 失败时拒绝，不退回离线结果',async()=>{
    mocked.prepare.mockRejectedValue(Error('unverified'));
    runManagedPotetoQa({pin:{}},{codex,ledger,signingKey:{},codingExitVerifier:{run:vi.fn()}});
    await expect(mocked.issue.mock.calls[0][1].prepareRunRevision({})).rejects.toThrow('unverified');
    expect(mocked.createRun).toHaveBeenCalledTimes(1);
  });
});
