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
  it('拒绝特殊文件而不阻塞读取', async () => {
    execFileSync('mkfifo', [path.join(skillDir, 'pipe')]);
    await assert.rejects(read(row));
  });
  it('拒绝提交目录软链接和非物理根目录', async () => {
    await fs.rename(path.join(root, commit), path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), path.join(root, commit));
    await assert.rejects(read(row));
    const link = path.join(root, 'root-link');
    await fs.symlink(root, link);
    await assert.rejects(createAgentSkillBundleReader(link)(row));
  });
  it('拒绝非法 UTF-8 和不可读取文件', async () => {
    const file = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(file, Buffer.from([0xff]));
    await assert.rejects(read(row));
    await fs.writeFile(file, original[0].content);
    await fs.chmod(file, 0);
    try { await assert.rejects(read(row)); } finally { await fs.chmod(file, 0o600); }
  });
  it('拒绝文件数量、总字节及深度超限', async () => {
    for (let i = 0; i < 99; i++) await fs.writeFile(path.join(skillDir, `file-${i}`), '');
    await assert.rejects(read(row));
    for (let i = 0; i < 99; i++) await fs.unlink(path.join(skillDir, `file-${i}`));
    await fs.writeFile(path.join(skillDir, 'large'), Buffer.alloc(2 * 1024 * 1024));
    await assert.rejects(read(row));
    await fs.unlink(path.join(skillDir, 'large'));
    const deep = path.join(skillDir, ...Array(16).fill('d'));
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(deep, 'file'), '');
    await assert.rejects(read(row));
  });
  it('拒绝不安全文件名与无效发布者数据', async () => {
    await fs.writeFile(path.join(skillDir, 'bad\\name'), '');
    await assert.rejects(read(row));
    assert.throws(() => hashAgentSkillBundle([{ path: '../SKILL.md', content: '' }]));
    assert.throws(() => hashAgentSkillBundle([{ path: 'SKILL.md', content: '\ud800' }]));
    assert.throws(() => hashAgentSkillBundle([{ path: 'SKILL.md', content: '' }, { path: '\ud800', content: '' }]));
    assert.throws(() => createAgentSkillBundleReader('../relative'));
  });
});
