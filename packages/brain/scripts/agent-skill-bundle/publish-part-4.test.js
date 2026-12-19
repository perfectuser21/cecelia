import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publish } from './publish.js';
import { createAgentSkillBundleReader } from '../../src/lib/agent-skill-bundle.js';

const script = fileURLToPath(new URL('./publish.js', import.meta.url));
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bundle-test-'));
  t.onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const root = path.join(dir, 'output');
  await fs.mkdir(repo); await fs.mkdir(root);
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'test'); git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', 'https://github.com/perfectuser21/zenithjoy-skills.git');
  await fs.mkdir(path.join(repo, 'demo', 'reference'), { recursive: true });
  await fs.writeFile(path.join(repo, 'demo', 'SKILL.md'), '技能\n');
  await fs.writeFile(path.join(repo, 'demo', 'reference', 'guide.txt'), 'text\n');
  git('add', '.'); git('commit', '-qm', 'initial');
  const commit = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', commit);
  return { dir, repo, root, commit, name: 'demo', git, env };
}

test('拒绝无效 UTF-8、超限文件和目标根符号链接', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.repo, 'demo', 'bad'), Buffer.from([0xff]));
  f.git('add', '.'); f.git('commit', '-qm', 'invalid');
  let commit = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', commit);
  await assert.rejects(publish({ ...f, commit }), /UTF-8|encoded data/);
  await fs.writeFile(path.join(f.repo, 'demo', 'bad'), Buffer.alloc(2 * 1024 * 1024 + 1));
  f.git('add', '.'); f.git('commit', '-qm', 'oversize');
  commit = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', commit);
  await assert.rejects(publish({ ...f, commit }), /超限/);
  const alias = path.join(f.dir, 'alias'); await fs.symlink(f.root, alias);
  await assert.rejects(publish({ ...f, root: alias }), /符号链接/);
});


test('拒绝 Git 子模块，且不发布未跟踪的工作树内容', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.repo, 'demo', 'untracked'), 'not in commit');
  await publish(f);
  await assert.rejects(fs.lstat(path.join(f.root, f.commit, f.name, 'untracked')), { code: 'ENOENT' });
  f.git('update-index', '--add', '--cacheinfo', `160000,${f.commit},demo/submodule`);
  f.git('commit', '-qm', 'submodule');
  const commit = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', commit);
  await assert.rejects(publish({ ...f, commit }), /子模块/);
});
