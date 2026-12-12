import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { codingExitCriteria, issueCodingExitReceipt } from './coding-exit-e2e-receipt.mjs';
import { createCodingExitProbe } from './coding-exit-signed-adapter.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const keys = generateKeyPairSync('ed25519');
const now = Date.parse('2026-12-11T05:30:00Z');
const baseIdentity = { repo: 'perfectuser21/cecelia', pr: 7252,
  task_id: '11111111-1111-4111-8111-111111111111', qa_run_id: '22222222-2222-4222-8222-222222222222',
  base: 'a'.repeat(40), head: 'b'.repeat(40), challenge_sha256: hash('challenge') };
const unchanged = n => ({ task_status:'in_progress', run_status:'running', event_count:0, exit_code:null, inspect_count:n, launch_count:0 });
const worker = { status:'exited', exit_code:1, receipt_sha256:hash('receipt') };
const base = { revision:baseIdentity.base, job_available:false, worker,
  positive:unchanged(0), running:unchanged(0), bad_signature:unchanged(0), wrong_run:unchanged(0) };
const candidate = { revision:baseIdentity.head, job_available:true, worker,
  positive:{ task_status:'failed', run_status:'failed', event_count:1, exit_code:1, inspect_count:1, launch_count:0 },
  running:unchanged(1), bad_signature:unchanged(1), wrong_run:unchanged(1) };
const recorded = '2026-12-11T05:29:00.000Z';
function setup() {
  const envelopes = codingExitCriteria.map(criterion => {
    const identity = { ...baseIdentity, criterion_sha256:hash(criterion) };
    return { identity, envelope: issueCodingExitReceipt({ identity, base_observation:base,
      candidate_observation:candidate, candidateRecordedAt:recorded, now:() => now }, keys.privateKey) };
  });
  const offline = vi.fn(async input => ({ ...input, observations:input.criteria.map(({criterion}) => ({
    criterion, passed:true, observation:'offline', bytes:Buffer.from('offline'), case_id:'offline-case',
    case_pin:{kind:'sha256',value:hash('offline')},
  })) }));
  return { envelopes, offline };
}
const input = revision => ({ repo:baseIdentity.repo, task_id:baseIdentity.task_id, revision,
  candidate_revision:baseIdentity.head, qa_run_id:baseIdentity.qa_run_id, stdin_sha256:hash('input'),
  criteria:codingExitCriteria.map(criterion => ({ criterion })) });

describe('受控对账差分探针', () => {
  it('同一签名观测绑定基线与候选，正确恢复失败与保守反例', async () => {
    const { envelopes, offline } = setup();
    const run = createCodingExitProbe({ envelopes, expectedIdentity:baseIdentity, publicKey:keys.publicKey, candidateRecordedAt:recorded,
      now:() => now, offline });
    const before = await run(input(baseIdentity.base));
    const after = await run(input(baseIdentity.head));
    expect(before.observations.map(x => x.passed)).toEqual([false, true]);
    expect(after.observations.map(x => x.passed)).toEqual([true, true]);
    expect(offline).not.toHaveBeenCalled();
  });
  it('拒绝伪签与非当前候选身份', async () => {
    const { envelopes, offline } = setup();
    const invalid = structuredClone(envelopes);
    invalid[0].envelope.signature = invalid[0].envelope.signature.replace(/^./, '!');
    expect(() => createCodingExitProbe({ envelopes:invalid, expectedIdentity:baseIdentity, publicKey:keys.publicKey,
      candidateRecordedAt:recorded, now:() => now, offline })).toThrow();
    const run = createCodingExitProbe({ envelopes, expectedIdentity:baseIdentity, publicKey:keys.publicKey, candidateRecordedAt:recorded,
      now:() => now, offline });
    await expect(run({ ...input(baseIdentity.head), candidate_revision:'c'.repeat(40) })).rejects.toThrow();
  });
  it('仅本合同判据走签名探针，其余判据原样交离线验收', async () => {
    const { envelopes, offline } = setup();
    const run = createCodingExitProbe({ envelopes, expectedIdentity:baseIdentity, publicKey:keys.publicKey, candidateRecordedAt:recorded,
      now:() => now, offline });
    const value = input(baseIdentity.head);
    value.criteria = [{criterion:codingExitCriteria[0]}, {criterion:'其他判据'}];
    const result = await run(value);
    expect(result.observations.map(x=>x.criterion)).toEqual([codingExitCriteria[0], '其他判据']);
    expect(offline).toHaveBeenCalledOnce();
  });
  it.each(['pr', 'base', 'challenge_sha256'])('拒绝受保护期望 %s 与回执不一致', key => {
    const { envelopes, offline } = setup();
    const changed = { ...baseIdentity, [key]:key === 'pr' ? 7253 : 'c'.repeat(key === 'base' ? 40 : 64) };
    expect(() => createCodingExitProbe({ envelopes, expectedIdentity:changed, publicKey:keys.publicKey,
      candidateRecordedAt:recorded, now:() => now, offline })).toThrow();
  });
  it('创建后超过有效期不能继续输出通过', async () => {
    const { envelopes, offline } = setup();
    let time = now;
    const run = createCodingExitProbe({ envelopes, expectedIdentity:baseIdentity, publicKey:keys.publicKey,
      candidateRecordedAt:recorded, now:() => time, offline });
    time += 15 * 60 * 1000;
    await expect(run(input(baseIdentity.head))).rejects.toThrow();
  });
});
