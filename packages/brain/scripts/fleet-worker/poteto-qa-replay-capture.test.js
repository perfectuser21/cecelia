import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openReplayCapture, purgeReplayEnvelope } from './poteto-qa-replay-capture.mjs';

const roots = [];
const options = { ownerUid: process.getuid(), protect: () => {} };
const envelope = { body: Buffer.from('fixture-with-no-real-secrets').toString('base64url'), signature: 'a'.repeat(86) };
const expiry = () => Date.now() + 60000;
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-replay-capture-'));
  roots.push(root);
  return path.join(root, 'capture');
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it('仅存一次受保护信封，同一实例新重试不覆盖且可删除', () => {
  const directory = setup(), file = path.join(directory, 'envelope.json');
  const capture = openReplayCapture(directory, options);
  try {
    const expiresAt = expiry();
    expect(capture.capture(envelope, expiresAt)).toBe(true);
    const recorded = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(recorded)).toEqual({ expires_at: expiresAt, envelope });
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(capture.capture({ ...envelope, signature: 'b'.repeat(86) }, expiry())).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(recorded);
    expect(fs.readdirSync(directory)).toEqual(['envelope.json']);
    expect(purgeReplayEnvelope(directory, options)).toBe(true);
    expect(purgeReplayEnvelope(directory, options)).toBe(false);
  } finally { capture.close(); }
});

it('拒绝目录链接、权限错误、超长信封、额外字段以及过期作用域，不保存任何正文', () => {
  const directory = setup(), external = path.join(path.dirname(directory), 'other');
  fs.mkdirSync(external, { mode: 0o700 });
  fs.symlinkSync(external, directory);
  expect(() => openReplayCapture(directory, options)).toThrow('qa_registrar_capture_untrusted');
  expect(() => purgeReplayEnvelope(directory, options)).toThrow('qa_registrar_capture_untrusted');
  expect(fs.readdirSync(external)).toEqual([]);
  fs.unlinkSync(directory);
  fs.mkdirSync(directory, { mode: 0o755 });
  expect(() => openReplayCapture(directory, options)).toThrow('qa_registrar_capture_untrusted');
  fs.rmdirSync(directory);
  const capture = openReplayCapture(directory, options);
  try {
    expect(() => capture.capture({ ...envelope, body:'a'.repeat(320001) }, expiry()))
      .toThrow('qa_registrar_capture_invalid');
    expect(() => capture.capture({ ...envelope, payload:'secret-not-to-persist' }, expiry()))
      .toThrow('qa_registrar_capture_invalid');
    expect(() => capture.capture(envelope, Date.now() - 1)).toThrow('qa_registrar_capture_invalid');
    expect(fs.existsSync(directory)).toBe(false);
  } finally { capture.close(); }
});

it('重启时恢复原过期约束，拒绝链接目标，不触及非取证数据', () => {
  const directory = setup(), file = path.join(directory, 'envelope.json');
  const original = openReplayCapture(directory, options);
  const deadline = expiry();
  expect(original.capture(envelope, deadline)).toBe(true);
  original.close();
  const later = openReplayCapture(directory, { ...options, now: () => deadline });
  later.close();
  expect(fs.existsSync(file)).toBe(false);
  fs.mkdirSync(directory, { mode:0o700 });
  const unrelated = path.join(path.dirname(directory), 'outside');
  fs.writeFileSync(unrelated, 'outside fixture');
  fs.symlinkSync(unrelated, file);
  expect(() => openReplayCapture(directory, options)).toThrow();
  expect(() => purgeReplayEnvelope(directory, options)).toThrow('qa_registrar_capture_untrusted');
  expect(fs.readFileSync(unrelated, 'utf8')).toBe('outside fixture');
  fs.unlinkSync(file);
  fs.writeFileSync(file, 'fixture-corruption-do-not-report', { mode: 0o600 });
  expect(() => openReplayCapture(directory, options)).toThrow(/^qa_registrar_capture_invalid$/);
  expect(purgeReplayEnvelope(directory, options)).toBe(true);
});
