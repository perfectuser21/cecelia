import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { verifyCodingExitBuildAttestation } from './coding-exit-image-attestation.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const now = 1797000000000;
const pair = generateKeyPairSync('ed25519');
const keyPin = digest(pair.publicKey.export({ type: 'spki', format: 'der' }));
const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const run = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const record = {
  schema_version: 'coding-exit-qa-build-attestation/v1',
  repository: 'perfectuser21/cecelia', task_id: uuid, pr_number: 7252, qa_run_id: run,
  base_revision: base, candidate_revision: head, role: 'candidate', revision: head,
  source_archive_sha256: '1'.repeat(64), dependency_sha256: '2'.repeat(64),
  builder_sha256: '3'.repeat(64), platform: 'linux/arm64', image_digest: 'sha256:' + '4'.repeat(64),
  challenge_sha256: '5'.repeat(64), issued_at_ms: now - 1000, expires_at_ms: now + 60000,
};

function fixture(body = record, signingKey = pair.privateKey) {
  const bytes = Buffer.from(JSON.stringify(body));
  const envelope = { body: bytes.toString('base64url'), signature: sign(null, bytes, signingKey).toString('base64url') };
  const { schema_version, revision, issued_at_ms, expires_at_ms, ...expected } = record;
  const consumed = new Set();
  const consume = vi.fn(async key => {
    if (consumed.has(key)) return false;
    consumed.add(key);
    return true;
  });
  return { envelope, expected, consume, verify: changes => verifyCodingExitBuildAttestation({
    envelope, publicKey: pair.publicKey, publicKeySha256: keyPin, expected, consume, now: () => now, ...changes,
  }) };
}

describe('受保护镜像构建证明', () => {
  it('接受同一任务、运行、候选和构建材料绑定的签名，只消费一次', async () => {
    const f = fixture();
    await expect(f.verify()).resolves.toMatchObject({ role: 'candidate', revision: head, image_digest: record.image_digest });
    await expect(f.verify()).rejects.toThrow('coding_exit_attestation_replayed');
    expect(f.consume).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['repository', 'perfectuser21/other'],
    ['task_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
    ['pr_number', 7253],
    ['qa_run_id', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
    ['base_revision', 'c'.repeat(40)], ['candidate_revision', 'd'.repeat(40)],
    ['role', 'baseline'], ['revision', base],
    ['source_archive_sha256', '6'.repeat(64)], ['dependency_sha256', '6'.repeat(64)],
    ['builder_sha256', '6'.repeat(64)], ['platform', 'linux/amd64'],
    ['image_digest', 'sha256:' + '6'.repeat(64)], ['challenge_sha256', '6'.repeat(64)],
  ])('拒绝已签名但与受信实测身份不符的 %s', async (field, value) => {
    const f = fixture({ ...record, [field]: value });
    await expect(f.verify()).rejects.toThrow('coding_exit_attestation_invalid');
    expect(f.consume).not.toHaveBeenCalled();
  });
  it('拒绝不可信签发密钥和签名篡改', async () => {
    const other = generateKeyPairSync('ed25519');
    await expect(fixture(record, other.privateKey).verify()).rejects.toThrow('coding_exit_attestation_invalid');
    await expect(fixture().verify({ publicKeySha256: 'f'.repeat(64) })).rejects.toThrow('coding_exit_attestation_invalid');
  });
  it.each([
    ['已过期', { ...record, issued_at_ms: now - 120000, expires_at_ms: now - 1 }],
    ['过长有效期', { ...record, expires_at_ms: now + 3600000 }],
    ['未来签发', { ...record, issued_at_ms: now + 10000 }],
    ['额外字段', { ...record, extra: true }],
    ['候选与基线相同', { ...record, candidate_revision: base, revision: base }],
  ])('拒绝%s', async (_name, body) => {
    const f = fixture(body);
    await expect(f.verify()).rejects.toThrow('coding_exit_attestation_invalid');
    expect(f.consume).not.toHaveBeenCalled();
  });
  it('没有可信原子去重记录时拒绝', async () => {
    await expect(fixture().verify({ consume: undefined })).rejects.toThrow('coding_exit_attestation_invalid');
  });
  it('同一角色同一随机挑战并发只能使用一次', async () => {
    const f = fixture();
    const results = await Promise.allSettled([f.verify(), f.verify()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  });
  it('签名者不同或签名内对象含重复键不能借用验证身份', async () => {
    const f = fixture();
    const raw = Buffer.from(JSON.stringify(record).replace(
      '"role":"candidate"', '"role":"baseline","role":"candidate"',
    ));
    const envelope = { body: raw.toString('base64url'), signature: sign(null, raw, pair.privateKey).toString('base64url') };
    await expect(f.verify({ envelope })).rejects.toThrow('coding_exit_attestation_invalid');
    expect(f.consume).not.toHaveBeenCalled();
  });
  it('受信原子账本不可用时拒绝验收', async () => {
    const f = fixture();
    await expect(f.verify({ consume: async () => { throw Error('storage unavailable'); } }))
      .rejects.toThrow('coding_exit_attestation_invalid');
  });
});
