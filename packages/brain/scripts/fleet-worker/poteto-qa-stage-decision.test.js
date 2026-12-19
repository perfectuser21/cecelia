import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { createStageDecisionJournal, verifyStageDecisionEnvelope } from './poteto-qa-stage-decision.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const foreign = generateKeyPairSync('ed25519');
const dirs = [];
const now = () => Date.parse('2026-12-10T02:07:00.000Z');
const hash = value => createHash('sha256').update(value).digest('hex');
const acceptance = ['核验原请求', '比较合并前产物', '正式部署后读回实际产物'];
const identity = {
  task_id: '2f7b9119-7402-4f63-a81f-b737114fbee4', repo: 'perfectuser21/cecelia', pr: 7235,
  base: 'a'.repeat(40), head: 'b'.repeat(40), criteria_sha256: hash(JSON.stringify(acceptance)),
};
const context = { identity, acceptance, stagePending: acceptance.slice(2), developmentActor: 'headed:original-owner',
  developmentRunId: null, candidateRecordedAt: '2026-12-10T02:00:00.000Z' };
const reviewer = 'poteto-qa:independent-review';
const claimId = '75a565c3-710c-44da-93de-b53ea1c6d2f9';
const competingId = 'c353590d-4dde-4967-a029-2c766d663cd5';
const threadId = '09c560c0-b47f-9b89-734d-916f3db5372c';
const materials = [{ criterion: acceptance[0], sha256: 'a'.repeat(64) }];
const more = [...materials, { criterion: acceptance[1], sha256: 'b'.repeat(64) }];
const claim = {
  schema_version: 'poteto-qa-stage-decision/v1', action: 'claim', ...identity,
  development_actor: context.developmentActor, development_run_id: context.developmentRunId,
  reviewer, claim_id: claimId, materials, previous_receipt_sha256: null, issued_at: '2026-12-10T02:01:00.000Z',
};

function envelope(body = claim, key = privateKey, raw = Buffer.from(JSON.stringify(body))) {
  return { body: raw.toString('base64url'), signature: sign(null, raw, key).toString('base64url') };
}

function complete(body = claim, pending = []) {
  return { ...body, action: 'complete', pending_criteria: pending, review_thread_id: threadId,
    issued_at: '2026-12-10T02:02:00.000Z' };
}

function fixture() {
  const area = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pstack-stage-decision-'));
  dirs.push(area);
  const opts = { root: path.join(area, 'decisions'), publicKey, now, ownerUid: process.getuid(),
    readerGid: process.getgid(), protectParents: false };
  return { opts, journal: createStageDecisionJournal(opts) };
}

afterEach(() => {
  for (const area of dirs.splice(0)) fs.rmSync(area, { recursive: true, force: true });
});

it('原样重投同一预约可恢复，异预约同材料只读，空决定完整绑定永久历史', () => {
  const { journal } = fixture();
  expect(journal.read(context)).toBeNull();
  const opened = journal.accept(envelope(), context, materials, reviewer);
  expect(opened).toMatchObject({ state: 'claimed', claim_id: claimId, claim });
  expect(journal.accept(envelope(), context, materials, reviewer)).toEqual(opened);
  expect(journal.accept(envelope({ ...claim, claim_id: competingId }), context, materials, reviewer))
    .toMatchObject({ state: 'in_progress', claim_id: claimId });

  const sealed = journal.accept(envelope(complete()), context, materials, reviewer);
  expect(sealed).toMatchObject({ state: 'decided', claim_id: claimId, decision: complete() });
  expect(journal.read(context)).toEqual(sealed);
  expect(journal.accept(envelope(complete()), context, materials, reviewer)).toEqual(sealed);
  expect(journal.accept(envelope({ ...claim, claim_id: competingId }), context, materials, reviewer)).toEqual(sealed);
  expect(() => journal.accept(envelope(complete(claim, acceptance.slice(2))), context, materials, reviewer))
    .toThrow('conflict');
});

it('严格增加独立材料时须绑定前一份空决定，绑定错误或替换材料无法开启复审', () => {
  const { journal } = fixture();
  journal.accept(envelope(), context, materials, reviewer);
  const old = journal.accept(envelope(complete()), context, materials, reviewer);
  const next = { ...claim, claim_id: competingId, materials: more, previous_receipt_sha256: old.receipt_sha256,
    issued_at: '2026-12-10T02:03:00.000Z' };
  const changed = [{ ...materials[0], sha256: 'c'.repeat(64) }, more[1]];
  expect(() => journal.accept(envelope({ ...next, previous_receipt_sha256: null }), context, more, reviewer))
    .toThrow('predecessor');
  expect(() => journal.accept(envelope({ ...next, materials: changed }), context, changed, reviewer)).toThrow('materials');
  const second = journal.accept(envelope(next), context, more, reviewer);
  expect(second.state).toBe('claimed');
  const done = { ...complete(next, acceptance.slice(2)), issued_at: '2026-12-10T02:04:00.000Z' };
  expect(journal.accept(envelope(done), context, more, reviewer)).toMatchObject({ state: 'decided', decision: done });
  expect(journal.read(context).decision.pending_criteria).toEqual(acceptance.slice(2));
});

it('未完成的判断禁止换材料或用另一预约填入结论', () => {
  const { journal } = fixture();
  const initial = journal.accept(envelope(), context, materials, reviewer);
  expect(() => journal.accept(envelope(complete({ ...claim, claim_id: competingId })), context, materials, reviewer))
    .toThrow('claim_mismatch');
  expect(() => journal.accept(envelope({ ...claim, materials: more, claim_id: competingId }), context, more, reviewer))
    .toThrow('in_progress');
  expect(journal.read(context)).toMatchObject({ state: 'in_progress', claim: initial.claim });
});

it('并行登记保留旧正决定，只有实际覆盖旧后置项的新材料才能再次送审', () => {
  const { journal } = fixture();
  journal.accept(envelope(), context, materials, reviewer);
  const initial = journal.accept(envelope(complete(claim, acceptance.slice(2))), context, more, reviewer);
  expect(initial.decision.materials).toEqual(materials);
  expect(initial.decision.pending_criteria).toEqual(acceptance.slice(2));
  const retry = { ...claim, claim_id: competingId, materials: more, previous_receipt_sha256: initial.receipt_sha256,
    issued_at: '2026-12-10T02:03:00.000Z' };
  expect(() => journal.accept(envelope(retry), context, more, reviewer)).toThrow('materials');
  const all = [...more, { criterion: acceptance[2], sha256: 'c'.repeat(64) }];
  const changed = { ...retry, materials: all };
  expect(journal.accept(envelope(changed), context, all, reviewer)).toMatchObject({ state: 'claimed', claim: changed });
  const done = { ...complete(changed), issued_at: '2026-12-10T02:04:00.000Z' };
  expect(journal.accept(envelope(done), context, all, reviewer)).toMatchObject({ state: 'decided', decision: done });
});

it('跨进程竞争同一份真实材料只会接受一个预约', async () => {
  const { opts, journal } = fixture();
  const module = fileURLToPath(new URL('./poteto-qa-stage-decision.mjs', import.meta.url));
  const program = `
    const [file, input] = process.argv.slice(1);
    const { createStageDecisionJournal } = await import(file);
    const {opts, observed, context, submitted, materials, reviewer} = JSON.parse(input);
    const journal = createStageDecisionJournal({...opts, now: () => observed});
    console.log(JSON.stringify(journal.accept(submitted, context, materials, reviewer)));
  `;
  const results = await Promise.all([claimId, competingId].map(claim_id => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', program, module, JSON.stringify({ opts: { ...opts, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
      observed: now(), context, submitted: envelope({ ...claim, claim_id }), materials, reviewer })])));
  expect(results.map(({ stdout }) => JSON.parse(stdout).state).sort()).toEqual(['claimed', 'in_progress']);
  expect(journal.read(context).state).toBe('in_progress');
});

it('拒绝签名、冻结身份、保留期及独立材料不匹配的判断', () => {
  const { journal, opts } = fixture();
  expect(() => journal.accept(envelope(claim, foreign.privateKey), context, materials, reviewer)).toThrow('signature');
  expect(() => journal.accept(envelope({ ...claim, head: 'e'.repeat(40) }), context, materials, reviewer)).toThrow('identity');
  expect(() => journal.accept(envelope({ ...claim, reviewer: context.developmentActor }), context, materials, context.developmentActor))
    .toThrow('reviewer');
  expect(() => journal.accept(envelope(), context, more, reviewer)).toThrow('materials');
  expect(() => journal.accept(envelope({ ...claim, issued_at: '2026-12-10T01:00:00.000Z' }), context, materials, reviewer)).toThrow('expired');
  expect(() => journal.accept(envelope(complete()), context, materials, reviewer)).toThrow('claim_mismatch');
  journal.accept(envelope(), context, materials, reviewer);
  expect(() => journal.accept(envelope(complete(claim, acceptance)), context, materials, reviewer)).toThrow('criteria');
  expect(() => createStageDecisionJournal({ ...opts, now: () => now() + 8 * 86400000 }).read(context)).toThrow('expired');
});

it('完整保留无材料的首次独立空决定，仅注册第一项受信材料后才发新预约', () => {
  const { journal } = fixture();
  const first = { ...claim, materials: [] };
  journal.accept(envelope(first), context, [], reviewer);
  const decision = journal.accept(envelope(complete(first)), context, [], reviewer);
  expect(decision.decision.materials).toEqual([]);
  expect(journal.accept(envelope({ ...first, claim_id: competingId }), context, [], reviewer)).toEqual(decision);
  const next = { ...claim, claim_id: competingId, previous_receipt_sha256: decision.receipt_sha256,
    issued_at: '2026-12-10T02:03:00.000Z' };
  expect(journal.accept(envelope(next), context, materials, reviewer)).toMatchObject({ state: 'claimed', claim: next });
});

it('签名验证可单独阻断错仓、重复键，记录路径和写入身份也必须受保护', () => {
  const encoded = envelope();
  expect(verifyStageDecisionEnvelope(encoded, publicKey)).toMatchObject(claim);
  expect(() => verifyStageDecisionEnvelope(envelope({ ...claim, repo: 'perfectuser21/another-repo' }), publicKey))
    .toThrow('identity');
  const repeatedKey = Buffer.from(JSON.stringify(claim).replace('"pr":7235', '"pr":7235,"pr":7235'));
  expect(() => verifyStageDecisionEnvelope(envelope(claim, privateKey, repeatedKey), publicKey)).toThrow('envelope');

  const { journal, opts } = fixture();
  const readOnly = createStageDecisionJournal({ ...opts, getuid: () => opts.ownerUid + 1 });
  expect(() => readOnly.accept(encoded, context, materials, reviewer)).toThrow('unauthorized');
  journal.accept(encoded, context, materials, reviewer);
  const record = path.join(opts.root, fs.readdirSync(opts.root)[0]);
  const moved = record + '.moved';
  fs.renameSync(record, moved);
  fs.symlinkSync(moved, record);
  expect(() => journal.read(context)).toThrow('path_unprotected');
});
