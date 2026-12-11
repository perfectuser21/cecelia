import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { issueCodingExitReceipt, readCodingExitReceipt } from './coding-exit-e2e-receipt.mjs';

const keys = generateKeyPairSync('ed25519');
const sha = text => createHash('sha256').update(text).digest('hex');
const now = Date.parse('2026-12-11T05:30:00.000Z');
const identity = { repo: 'perfectuser21/cecelia', pr: 7252,
  task_id: '11111111-1111-4111-8111-111111111111', qa_run_id: '22222222-2222-4222-8222-222222222222',
  base: 'a'.repeat(40), head: 'b'.repeat(40),
  criterion_sha256: sha('绑定任务和运行的已签名退出回执才可回收'), challenge_sha256: sha('fresh challenge') };
const keptBase = { task_status: 'in_progress', run_status: 'running', event_count: 0, exit_code: null, inspect_count: 0, launch_count: 0 };
const keptCandidate = { ...keptBase, inspect_count: 1 };
const worker = { status: 'exited', exit_code: 1, receipt_sha256: sha('signed worker receipt') };
const base = { revision: identity.base, job_available: false, worker, positive: keptBase,
  running: keptBase, bad_signature: keptBase, wrong_run: keptBase };
const candidate = { revision: identity.head, job_available: true, worker,
  positive: { task_status: 'failed', run_status: 'failed', event_count: 1, exit_code: 1, inspect_count: 1, launch_count: 0 },
  running: keptCandidate, bad_signature: keptCandidate, wrong_run: keptCandidate };
const input = () => ({ identity, base_observation: structuredClone(base),
  candidate_observation: structuredClone(candidate), candidateRecordedAt: '2026-12-11T05:29:00.000Z', now: () => now });
const issue = value => issueCodingExitReceipt(value, keys.privateKey);
const read = (envelope, overrides = {}) => readCodingExitReceipt(envelope, {
  identity, publicKey: keys.publicKey, candidateRecordedAt: '2026-12-11T05:29:00.000Z', now: () => now, ...overrides,
});

describe('受控远程编码退出差分回执', () => {
  it('对冻结身份和真实正反例观测签发并读回，不接受 passed 字段', () => {
    const result = read(issue(input()));
    expect(result.base_observation.job_available).toBe(false);
    expect(result.candidate_observation.positive).toEqual(candidate.positive);
    expect(Object.isFrozen(result.candidate_observation.positive)).toBe(true);
    const forged = input(); forged.candidate_observation.passed = true;
    expect(() => issue(forged)).toThrow();
  });
  it.each([
    ['基线误当成功', value => { value.base_observation.positive = candidate.positive; }],
    ['基线错误入口', value => { value.base_observation.job_available = true; }],
    ['候选缺实际调度入口', value => { value.candidate_observation.job_available = false; }],
    ['worker 退出回执缺摘要', value => { value.candidate_observation.worker.receipt_sha256 = ''; }],
    ['候选无事件', value => { value.candidate_observation.positive.event_count = 0; }],
    ['候选未检查远程', value => { value.candidate_observation.positive.inspect_count = 0; }],
    ['候选发生重派', value => { value.candidate_observation.positive.launch_count = 1; }],
    ['基线虚构检查远程', value => { value.base_observation.positive.inspect_count = 1; }],
    ['仍在运行误回收', value => { value.candidate_observation.running = candidate.positive; }],
    ['坏签名误回收', value => { value.candidate_observation.bad_signature = candidate.positive; }],
    ['运行错绑误回收', value => { value.candidate_observation.wrong_run = candidate.positive; }],
    ['基线与候选修订不符', value => { value.candidate_observation.revision = value.identity.base; }],
  ])('拒绝%s', (_name, mutate) => {
    const value = input(); mutate(value); expect(() => issue(value)).toThrow();
  });
  it('拒绝伪签、错身份、未知判据和过期回执', () => {
    const envelope = issue(input());
    const signature = (envelope.signature[0] === 'A' ? 'B' : 'A') + envelope.signature.slice(1);
    expect(() => read({ ...envelope, signature })).toThrow();
    expect(() => read(envelope, { identity: { ...identity, head: 'c'.repeat(40) } })).toThrow();
    expect(() => read(envelope, { now: () => now + 15 * 60 * 1000 })).toThrow();
    expect(() => read(envelope, { candidateRecordedAt: '2026-12-11T05:31:00.000Z' })).toThrow();
    const value = input(); value.identity = { ...identity, criterion_sha256: sha('无关判据') };
    expect(() => issue(value)).toThrow();
  });
  it('拒绝变更的消息体、其他公钥、相同任务和运行 ID，以及伪装原始结果', () => {
    const envelope = issue(input());
    const changed = JSON.parse(Buffer.from(envelope.body, 'base64url'));
    changed.candidate_observation.positive.task_status = 'in_progress';
    expect(() => read({ ...envelope, body: Buffer.from(JSON.stringify(changed)).toString('base64url') })).toThrow();
    expect(() => read(envelope, { publicKey: generateKeyPairSync('ed25519').publicKey })).toThrow();
    const sameId = input(); sameId.identity = { ...identity, qa_run_id: identity.task_id };
    expect(() => issue(sameId)).toThrow();
    const extra = input(); extra.base_observation.positive.passed = false;
    expect(() => issue(extra)).toThrow();
  });
  it('支持冻结候选时间中的微秒且不接受签发时间早于候选', () => {
    const value = input(); value.candidateRecordedAt = '2026-12-11T05:30:00.000001Z';
    expect(() => issue(value)).toThrow();
    value.now = () => now + 1;
    expect(() => issue(value)).not.toThrow();
  });
});
