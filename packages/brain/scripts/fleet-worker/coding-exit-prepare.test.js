import { describe, it, expect, vi } from 'vitest';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { prepareCodingExitEvidence } from './coding-exit-prepare.mjs';
import { codingExitCriteria, issueCodingExitReceipt } from './coding-exit-e2e-receipt.mjs';

const identity = Object.freeze({ repo:'perfectuser21/cecelia', pr:7252, task_id:'11111111-1111-4111-8111-111111111111', base:'a'.repeat(40), head:'b'.repeat(40) });
const qaRun = '22222222-2222-4222-8222-222222222222';
const ctx = { identity, criteria:codingExitCriteria.map(criterion => ({criterion})), acceptance:[...codingExitCriteria], qaRun, candidateRecordedAt:'2026-12-11T05:29:00.000Z' };

describe('coding exit protected preparation', () => {
  it('其他任务保持原探针', async () => {
    const verifier = { run:vi.fn() }, offline = vi.fn();
    expect(await prepareCodingExitEvidence({...ctx, acceptance:['其他']}, {verifier, offline})).toBe(offline);
    expect(verifier.run).not.toHaveBeenCalled();
  });
  it('缺一个精确判据时拒绝而不是退回', async () => {
    const verifier = {run:vi.fn()}, offline=vi.fn();
    await expect(prepareCodingExitEvidence({...ctx,criteria:ctx.criteria.slice(0,1)}, {verifier,offline})).rejects.toThrow();
    expect(verifier.run).not.toHaveBeenCalled();
  });
  it('从独立签名回执获取基线和候选观测', async () => {
    const pair=generateKeyPairSync('ed25519'), hash=x=>createHash('sha256').update(x).digest('hex');
    const unchanged=n=>({task_status:'in_progress',run_status:'running',event_count:0,exit_code:null,inspect_count:n,launch_count:0});
    const worker={status:'exited',exit_code:1,receipt_sha256:hash('worker')};
    const observe=(revision,candidate)=>({revision,job_available:candidate,worker,
      positive:candidate?{task_status:'failed',run_status:'failed',event_count:1,exit_code:1,inspect_count:1,launch_count:0}:unchanged(0),
      running:unchanged(Number(candidate)),bad_signature:unchanged(Number(candidate)),wrong_run:unchanged(Number(candidate))});
    const verifier={publicKey:pair.publicKey,run:vi.fn(async request=>({envelopes:codingExitCriteria.map(criterion=>{
      const receiptIdentity={...request.identity,criterion_sha256:hash(criterion)};
      return {identity:receiptIdentity,envelope:issueCodingExitReceipt({identity:receiptIdentity,
        base_observation:observe(identity.base,false),candidate_observation:observe(identity.head,true),
        candidateRecordedAt:ctx.candidateRecordedAt},pair.privateKey)};
    })}))};
    const offline=vi.fn(), probe=await prepareCodingExitEvidence(ctx,{verifier,offline});
    const result=await probe({repo:identity.repo,task_id:identity.task_id,revision:identity.head,
      candidate_revision:identity.head,qa_run_id:qaRun,stdin_sha256:hash('input'),criteria:ctx.criteria});
    expect(result.observations.map(item=>item.passed)).toEqual([true,true]);
    expect(offline).not.toHaveBeenCalled();
  });
  it('不能让未经验证的探针输出充当签名结果', async () => {
    const verifier={run:vi.fn(async()=>({envelopes:[]}))},offline=vi.fn();
    await expect(prepareCodingExitEvidence(ctx,{verifier,offline})).rejects.toThrow();
    expect(verifier.run).toHaveBeenCalledOnce();
    expect(offline).not.toHaveBeenCalled();
    expect(verifier.run.mock.calls[0][0].identity).toMatchObject(identity);
    expect(verifier.run.mock.calls[0][0].identity.challenge_sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
