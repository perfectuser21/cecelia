import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { stageDecisionJournalSchema, verifyStageDecisionEnvelope } from './poteto-qa-stage-decision.mjs';
import { createStageDecisionOutbox } from './poteto-qa-stage-outbox.mjs';
import { submitStageDecision } from './poteto-qa-stage-submit.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const dirs = [];
const digest = value => createHash('sha256').update(value).digest('hex');
const acceptance = ['验证真实候选', '正式发布后读回目标产物'];
const identity = { task_id: '2f7b9119-7402-4f63-a81f-b737114fbee4', repo: 'perfectuser21/cecelia', pr: 7250,
  base: 'a'.repeat(40), head: 'b'.repeat(40), criteria_sha256: digest(JSON.stringify(acceptance)) };
const context = { identity, acceptance, stagePending: acceptance.slice(1), developmentActor: 'headed:original-owner',
  developmentRunId: null, candidateRecordedAt: '2026-12-10T02:00:00.000Z' };
const submittedClaim = { schema_version: stageDecisionJournalSchema, action: 'claim', ...identity,
  development_actor: context.developmentActor, development_run_id: context.developmentRunId,
  reviewer: 'poteto-qa:independent-review', claim_id: '75a565c3-710c-44da-93de-b53ea1c6d2f9',
  materials: [{ criterion: acceptance[0], sha256: 'c'.repeat(64) }], previous_receipt_sha256: null,
  issued_at: '2026-12-10T02:01:00.000Z' };
const completion = { ...submittedClaim, action: 'complete', pending_criteria: [],
  review_thread_id: '09c560c0-b47f-9b89-734d-916f3db5372c', issued_at: '2026-12-10T02:02:00.000Z' };

function seal(body, key = privateKey) {
  const bytes = Buffer.from(JSON.stringify(body));
  return { body: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') };
}

const claim = verifyStageDecisionEnvelope(seal(submittedClaim), publicKey);

function fixture(ready = true) {
  const area = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pstack-stage-outbox-'));
  dirs.push(area);
  const root = path.join(area, 'outbox');
  if (ready) fs.mkdirSync(root, { mode: 0o700 });
  const options = { root, publicKey, protectParents: false };
  return { root, options, spool: createStageDecisionOutbox(options) };
}

function saveInNewProcess(options, envelope) {
  const file = fileURLToPath(new URL('./poteto-qa-stage-outbox.mjs', import.meta.url));
  const executable = `
    const { createStageDecisionOutbox } = await import(process.argv[1]);
    const { options, context, claim, envelope } = JSON.parse(process.argv[2]);
    const spool = createStageDecisionOutbox(options);
    console.log(JSON.stringify(spool.save(context, claim, envelope)));
  `;
  const args = [file, JSON.stringify({ options: { ...options, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    context, claim, envelope })];
  return promisify(execFile)(process.execPath, ['--input-type=module', '-e', executable, ...args]);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

it('部署准备缺失、执行账户不符或者路径可被替换时拒绝就绪', () => {
  const { root, options, spool } = fixture(false);
  expect(() => spool.ready()).toThrow('not_ready');
  fs.mkdirSync(root, { mode: 0o755 });
  expect(() => spool.ready()).toThrow('not_ready');
  fs.chmodSync(root, 0o700);
  expect(spool.ready()).toBe(true);
  expect(() => createStageDecisionOutbox({ ...options, reviewerUid: process.getuid() + 1 }).ready())
    .toThrow('not_ready');
  const target = root + '-real';
  fs.renameSync(root, target);
  fs.symlinkSync(target, root);
  expect(() => spool.ready()).toThrow('not_ready');
  expect(() => createStageDecisionOutbox({ ...options, root: 'relative' })).toThrow('configuration');
});

it('原进程退出后只读恢复签过的原始完成信封', async () => {
  const { root, options, spool } = fixture();
  expect(spool.read(context, claim)).toBeNull();
  const envelope = seal(completion);
  const { stdout } = await saveInNewProcess(options, envelope);
  const expected = { envelope, receipt_sha256: verifyStageDecisionEnvelope(envelope, publicKey).receipt_sha256 };
  expect(JSON.parse(stdout)).toEqual(expected);
  expect(spool.read(context, claim)).toEqual(expected);
  expect(spool.save(context, claim, envelope)).toEqual(expected);
  expect(fs.readdirSync(root)).toHaveLength(1);
  const altered = seal({ ...completion, pending_criteria: acceptance.slice(1) });
  expect(() => spool.save(context, claim, altered)).toThrow('conflict');
  expect(spool.read(context, claim)).toEqual(expected);
});

it('两个真实进程竞争同一预约，先落盘的签名决定永久胜出', async () => {
  const { root, options, spool } = fixture();
  const left = seal(completion);
  const right = seal({ ...completion, pending_criteria: acceptance.slice(1) });
  const results = await Promise.allSettled([saveInNewProcess(options, left), saveInNewProcess(options, right)]);
  const accepted = results.filter(result => result.status === 'fulfilled');
  const refused = results.filter(result => result.status === 'rejected');
  expect(accepted).toHaveLength(1);
  expect(refused).toHaveLength(1);
  expect(refused[0].reason.stderr).toContain('poteto_qa_stage_outbox_conflict');
  expect(spool.read(context, claim)).toEqual(JSON.parse(accepted[0].value.stdout));
  expect(fs.readdirSync(root)).toHaveLength(1);
});

it('实际 Unix 通道连续忙后，只按重启前落盘的签名信封送审', async () => {
  const { options, spool } = fixture();
  const area = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'pstack-outbox-socket-'));
  dirs.push(area);
  const socket = path.join(area, 'registrar');
  const submitted = seal(completion);
  await saveInNewProcess(options, submitted);
  const observed = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    observed.push({ uri: request.url, body: JSON.parse(raw) });
    const decision = verifyStageDecisionEnvelope(JSON.parse(raw), publicKey);
    response.statusCode = observed.length <= 2 ? 429 : 200;
    response.end(JSON.stringify({ receipt_sha256: decision.receipt_sha256 }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(submitStageDecision(submitted, socket)).rejects.toThrow('qa_stage_submit_unavailable');
    }
    const restored = spool.read(context, claim);
    await expect(submitStageDecision(restored.envelope, socket)).resolves.toEqual({ receipt_sha256: restored.receipt_sha256 });
    expect(observed).toEqual(Array.from({ length: 3 }, () => ({ uri: '/v1/stage-decision', body: submitted })));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

it('拒绝领取信封、外部签名、错候选、开发人、独立材料或预约', () => {
  const { spool } = fixture();
  for (const submitted of [seal(submittedClaim), seal(completion, other.privateKey),
    seal({ ...completion, head: 'd'.repeat(40) }), seal({ ...completion, development_actor: 'headed:other' }),
    seal({ ...completion, materials: [] }), seal({ ...completion, claim_id: '09c560c0-b47f-9b89-734d-916f3db5372d' })]) {
    expect(() => spool.save(context, claim, submitted)).toThrow();
  }
  expect(() => spool.save(context, { ...claim, receipt_sha256: '0'.repeat(64) }, seal(completion))).toThrow('claim');
  expect(spool.read(context, claim)).toBeNull();
});

it('恢复时拒绝权限改变、链接及被篡改的记录', () => {
  const { root, spool } = fixture();
  spool.save(context, claim, seal(completion));
  const directory = path.join(root, fs.readdirSync(root)[0]);
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  fs.chmodSync(file, 0o640);
  expect(() => spool.read(context, claim)).toThrow('record');
  fs.chmodSync(file, 0o600);
  fs.linkSync(file, file + '.link');
  expect(() => spool.read(context, claim)).toThrow('record');
  fs.unlinkSync(file + '.link');
  fs.renameSync(file, file + '.moved');
  fs.symlinkSync(file + '.moved', file);
  expect(() => spool.read(context, claim)).toThrow('record');
  fs.unlinkSync(file);
  fs.renameSync(file + '.moved', file);
  fs.writeFileSync(file, JSON.stringify(seal(completion, other.privateKey)));
  expect(() => spool.read(context, claim)).toThrow('signature');
});
