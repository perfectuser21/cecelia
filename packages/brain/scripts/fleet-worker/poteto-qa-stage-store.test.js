import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { createPotetoQaStageStore, readStageReview, stageReviewSchema } from './poteto-qa-stage-store.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const foreign = generateKeyPairSync('ed25519');
const directories = [];
const now = () => Date.parse('2026-12-10T02:07:00.000Z');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const acceptance = ['真实候选运行', '正式发布后读回原业务', '正式发布后读回原签名'];
const identity = {
  task_id: '2f7b9119-7402-4f63-a81f-b737114fbee4',
  repo: 'perfectuser21/cecelia',
  pr: 7235,
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  criteria_sha256: digest(JSON.stringify(acceptance)),
};
const context = {
  identity,
  acceptance,
  stagePending: acceptance.slice(1),
  developmentActor: 'headed:original-owner',
  developmentRunId: null,
  candidateRecordedAt: '2026-12-10T02:00:00.000Z',
};
const body = {
  schema_version: stageReviewSchema,
  ...identity,
  development_actor: context.developmentActor,
  development_run_id: context.developmentRunId,
  pending_criteria: acceptance.slice(1),
  review_thread_id: '09c560c0-b47f-9b89-734d-916f3db5372c',
  reviewer: 'poteto-qa:independent-review',
  issued_at: '2026-12-10T02:01:00.000Z',
};

function seal(value = body, key = privateKey, raw = Buffer.from(JSON.stringify(value))) {
  return { body: raw.toString('base64url'), signature: sign(null, raw, key).toString('base64url') };
}

function verify(envelope = seal(), changes = {}) {
  return readStageReview(envelope, { ...context, now, publicKey, ...changes });
}

function fixture() {
  const area = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pstack-qa-exact-stage-'));
  directories.push(area);
  const root = path.join(area, 'stages');
  const opts = { root, publicKey, now, ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false };
  return { area, root, opts, registry: createPotetoQaStageStore(opts) };
}

afterEach(() => {
  for (const area of directories.splice(0)) fs.rmSync(area, { recursive: true, force: true });
});

it('验证独立 Ed25519 声明并对核准原文计算摘要', () => {
  const envelope = seal();
  expect(verify(envelope)).toEqual({ ...body, receipt_sha256: digest(Buffer.from(envelope.body, 'base64url')) });
  expect(() => verify(seal(body, foreign.privateKey))).toThrow('poteto_qa_stage_signature_invalid');
  expect(() => verify({ ...envelope, extra: true })).toThrow('poteto_qa_stage_envelope_invalid');
  expect(() => verify({ ...envelope, signature: envelope.signature + '=' })).toThrow('poteto_qa_stage_envelope_invalid');
  const repeated = Buffer.from(JSON.stringify(body).replace('"pr":7235', '"pr":7235,"pr":7235'));
  expect(() => verify(seal(body, privateKey, repeated))).toThrow('poteto_qa_stage_envelope_invalid');
});

it('并发首次登记同一凭证后两个调用读回同一份记录', async () => {
  const { root, registry } = fixture();
  const args = [fileURLToPath(new URL('./poteto-qa-stage-store.mjs', import.meta.url)), JSON.stringify({
    root, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), context, envelope: seal(), observed: now(),
  })];
  const program = `
    const [module, input] = process.argv.slice(1);
    const { root, publicKey, context, envelope, observed } = JSON.parse(input);
    const { createPotetoQaStageStore } = await import(module);
    const registry = createPotetoQaStageStore({
      root, publicKey, now: () => observed,
      ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false,
    });
    console.log(JSON.stringify(registry.register(envelope, context)));
  `;
  const results = await Promise.all(Array.from({ length: 2 }, () =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, ...args])));
  expect(results.map(({ stdout }) => JSON.parse(stdout))).toEqual([verify(), verify()]);
  expect(registry.read(context)).toEqual(verify());
  expect(fs.readdirSync(root)).toHaveLength(1);
});

it.each([
  { repo: 'perfectuser21/another-repo' },
  { task_id: '959b1536-d81e-4701-bd48-f2a0407f1a4a' },
  { pr: 7236 },
  { base: 'c'.repeat(40) },
  { head: 'c'.repeat(40) },
  { criteria_sha256: 'd'.repeat(64) },
  { development_actor: 'headed:different-owner' },
  { development_run_id: '6911aa3b-aed7-4637-8c28-b756351c2efb' },
])('拒绝已签名但漂移的身份 %o', patch => {
  expect(() => verify(seal({ ...body, ...patch }))).toThrow('poteto_qa_stage_identity_mismatch');
});

it('拒绝开发者本人以及越过候选已登记待定范围的阶段', () => {
  expect(() => verify(seal({ ...body, reviewer: context.developmentActor }))).toThrow('poteto_qa_stage_reviewer_invalid');
  for (const invalid of [[...body.pending_criteria].reverse(), [acceptance[1], acceptance[1]], [acceptance[0]], ['新编的标准'], acceptance, []]) {
    expect(() => verify(seal({ ...body, pending_criteria: invalid }))).toThrow('poteto_qa_stage_criteria_invalid');
  }
  expect(() => verify(seal({ ...body, pending_criteria: acceptance }), { stagePending: acceptance })).toThrow('poteto_qa_stage_criteria_invalid');
});

it('受保护的固定合前配方不可被延后', () => {
  const pinned = '独立验收：README.md 新增可见标题「Production」';
  const criteria = [acceptance[0], pinned];
  const nextIdentity = { ...identity, criteria_sha256: digest(JSON.stringify(criteria)) };
  expect(() => verify(seal({ ...body, ...nextIdentity, pending_criteria: [pinned] }), {
    identity: nextIdentity, acceptance: criteria, stagePending: [pinned],
  })).toThrow('poteto_qa_stage_criteria_invalid');
});

it('拒绝过期、未来与早于候选冻结的授权，历史缺时间字段仍校验年龄', () => {
  expect(() => verify(seal(), { candidateRecordedAt: '2026-12-10T02:02:00.000Z' })).toThrow('poteto_qa_stage_expired');
  expect(() => verify(seal(), { maxAgeMs: 60_000 })).toThrow('poteto_qa_stage_expired');
  expect(() => verify(seal({ ...body, issued_at: '2026-12-10T02:08:00.000Z' }))).toThrow('poteto_qa_stage_expired');
  expect(verify(seal(), { candidateRecordedAt: undefined }).pending_criteria).toEqual(body.pending_criteria);
});

it('独立注册后真实读回，对不同候选或基线只返回无记录', () => {
  const { root, registry } = fixture();
  expect(registry.read(context)).toBeNull();
  expect(registry.register(seal(), context)).toEqual(verify());
  expect(registry.register(seal(), context)).toEqual(verify());
  expect(registry.read(context)).toEqual(verify());
  expect(registry.read({ ...context, identity: { ...identity, head: 'c'.repeat(40) } })).toBeNull();
  expect(registry.read({ ...context, identity: { ...identity, base: 'c'.repeat(40) } })).toBeNull();
  expect(fs.readdirSync(root)).toHaveLength(1);
  const record = path.join(root, fs.readdirSync(root)[0], 'receipt.json');
  expect(fs.statSync(record).mode & 0o777).toBe(0o640);
});

it('同一准确候选禁止换证，worker 只读，错误记录绝不当作首次缺失', () => {
  const { root, opts, registry } = fixture();
  registry.register(seal(), context);
  const worker = createPotetoQaStageStore({ ...opts, getuid: () => opts.ownerUid + 1 });
  expect(worker.read(context)).toEqual(verify());
  expect(() => worker.register(seal(), context)).toThrow('poteto_qa_stage_unauthorized');
  expect(() => registry.register(seal({ ...body, pending_criteria: [acceptance[1]] }), context)).toThrow('poteto_qa_stage_conflict');
  const record = path.join(root, fs.readdirSync(root)[0], 'receipt.json');
  fs.writeFileSync(record, '{}');
  expect(() => registry.read(context)).toThrow('poteto_qa_stage_record_invalid');
  expect(() => registry.register(seal(), context)).toThrow('poteto_qa_stage_record_invalid');
  fs.unlinkSync(record);
  expect(() => registry.read(context)).toThrow('poteto_qa_stage_record_invalid');
});

it('已经保存的授权超期后拒绝读取，也不能通过原工单声明重放', () => {
  const { opts, registry } = fixture();
  registry.register(seal(), context);
  const expired = createPotetoQaStageStore({ ...opts, now: () => now() + 8 * 24 * 60 * 60 * 1000 });
  expect(() => expired.read(context)).toThrow('poteto_qa_stage_expired');
  expect(() => expired.register(seal(), context)).toThrow('poteto_qa_stage_expired');
});

it('拒绝放宽目录权限、记录符号链接和硬链接', () => {
  const { area, root, registry } = fixture();
  registry.register(seal(), context);
  const directory = path.join(root, fs.readdirSync(root)[0]);
  const record = path.join(directory, 'receipt.json');
  const elsewhere = path.join(area, 'elsewhere');
  fs.renameSync(record, elsewhere);
  fs.symlinkSync(elsewhere, record);
  expect(() => registry.read(context)).toThrow('poteto_qa_stage_record_invalid');
  fs.unlinkSync(record);
  fs.linkSync(elsewhere, record);
  expect(() => registry.read(context)).toThrow('poteto_qa_stage_record_invalid');
  fs.unlinkSync(elsewhere);
  fs.chmodSync(directory, 0o770);
  expect(() => registry.read(context)).toThrow('poteto_qa_stage_path_unprotected');
});
