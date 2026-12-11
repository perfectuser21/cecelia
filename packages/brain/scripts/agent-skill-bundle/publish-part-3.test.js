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

test('拒绝 Git 符号链接和缺失 SKILL.md', async t => {
  const f = await fixture(t);
  await fs.symlink('/etc/passwd', path.join(f.repo, 'demo', 'link'));
  f.git('add', '.'); f.git('commit', '-qm', 'link');
  let commit = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', commit);
  await assert.rejects(publish({ ...f, commit }), /符号链接/);
  await fs.rm(path.join(f.repo, 'demo', 'link')); await fs.rm(path.join(f.repo, 'demo', 'SKILL.md'));
  f.git('add', '-A'); f.git('commit', '-qm', 'missing');
  commit = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', commit);
  await assert.rejects(publish({ ...f, commit }));
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('拒绝篡改的现有包及目标符号链接，保留原数据', async t => {
  const f = await fixture(t);
  await publish(f);
  const target = path.join(f.root, f.commit, f.name);
  await fs.writeFile(path.join(target, 'SKILL.md'), 'tampered');
  await assert.rejects(publish(f), /目标已存在/);
  assert.equal(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8'), 'tampered');
  const foreign = path.join(f.dir, 'foreign');
  await fs.mkdir(foreign); await fs.writeFile(path.join(foreign, 'sentinel'), 'preserved');
  await fs.rename(target, `${target}-saved`);
  await fs.symlink(foreign, target);
  await assert.rejects(publish(f), /目标已存在/);
  assert.equal(await fs.readlink(target), foreign);
  assert.equal(await fs.readFile(path.join(foreign, 'sentinel'), 'utf8'), 'preserved');
});
