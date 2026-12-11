import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgentSkillBundleReader, hashAgentSkillBundle } from './agent-skill-bundle.js';

const commit = 'a'.repeat(40);
const original = [
  { path: 'SKILL.md', content: '# 测试\n' },
  { path: 'references/guide.md', content: '指南\n' },
];
let root, skillDir, row, read;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skill-bundle-')));
  skillDir = path.join(root, commit, 'demo-skill');
  await fs.mkdir(path.join(skillDir, 'references'), { recursive: true });
  for (const file of original) await fs.writeFile(path.join(skillDir, file.path), file.content);
  row = { name: 'demo-skill', status: 'active', metadata: { agent_api: {
    source_commit: commit, bundle_sha256: hashAgentSkillBundle(original),
  } } };
  read = createAgentSkillBundleReader(root);
});
afterEach(async () => {
  await fs.chmod(skillDir, 0o700).catch(() => {});
  await fs.rm(root, { recursive: true, force: true });
});

describe('可信技能包读取', () => {
  it('读取完整目录并排序，返回登记来源', async () => {
    assert.deepEqual(await read(row), { name: row.name, files: original,
      source_commit: commit, bundle_sha256: row.metadata.agent_api.bundle_sha256 });
  });
  it('摘要按独立编码计算，不受输入文件顺序影响', () => {
    const chunks = [Buffer.from('agent-skill-bundle-v1\0')];
    for (const file of original) for (const value of [file.path, file.content]) {
      const data = Buffer.from(value), size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(data.length));
      chunks.push(size, data);
    }
    const expected = createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
    assert.equal(expected, '1a794bc0e988e5f2f2d64eb9bf2be41a19acdd4ed1fb0a22376231e7431f6bc6');
    assert.equal(hashAgentSkillBundle([...original].reverse()), expected);
  });
  it('篡改文件后失败且错误不含文件内容', async () => {
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '机密测试内容');
    await assert.rejects(read(row), error => error.message === '技能包无效或不可读取');
  });
  it('拒绝无登记、停用、非法名称、提交及摘要', async () => {
    const bad = [null, { ...row, status: 'disabled' }, { ...row, name: '../secret' },
      { ...row, name: 'foo/bar' }, { ...row, metadata: {} },
      { ...row, metadata: { agent_api: { source_commit: 'abc', bundle_sha256: 'a'.repeat(64) } } },
      { ...row, metadata: { agent_api: { source_commit: commit, bundle_sha256: '../x' } } }];
    for (const value of bad) await assert.rejects(read(value));
  });
  it('拒绝缺入口和缺目录', async () => {
    await fs.unlink(path.join(skillDir, 'SKILL.md'));
    await assert.rejects(read(row));
    await assert.rejects(read({ ...row, name: 'missing' }));
  });
  it('拒绝文件与目录软链接', async () => {
    const link = path.join(skillDir, 'link');
    await fs.symlink(path.join(skillDir, 'SKILL.md'), link);
    await assert.rejects(read(row));
    await fs.unlink(link);
    await fs.symlink(path.join(skillDir, 'references'), link);
    await assert.rejects(read(row));
  });
});
