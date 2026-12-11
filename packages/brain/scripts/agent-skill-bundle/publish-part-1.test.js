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

test('离线命令发布并通过真实读取器验证，重复执行幂等', async t => {
  const f = await fixture(t);
  const run = () => spawnSync(process.execPath, [script, f.repo, f.root, f.commit, f.name], { env: f.env, encoding: 'utf8' });
  const first = run(); assert.equal(first.status, 0, first.stderr);
  const metadata = JSON.parse(first.stdout).agent_api;
  assert.equal(metadata.source_commit, f.commit);
  const bundle = await createAgentSkillBundleReader(f.root)({ name: f.name, status: 'active', metadata: { agent_api: metadata } });
  assert.deepEqual(bundle.files, [{ path: 'SKILL.md', content: '技能\n' }, { path: 'reference/guide.txt', content: 'text\n' }]);
  const again = run(); assert.equal(again.status, 0, again.stderr); assert.equal(again.stdout, first.stdout);
});

test('经脚本符号链接执行时仍发布真实技能包', async t => {
  const f = await fixture(t);
  const alias = path.join(f.dir, 'publish-alias.js');
  await fs.symlink(script, alias);
  const run = spawnSync(process.execPath, [alias, f.repo, f.root, f.commit, f.name], { env: f.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const metadata = JSON.parse(run.stdout).agent_api;
  const bundle = await createAgentSkillBundleReader(f.root)({ name: f.name, status: 'active', metadata: { agent_api: metadata } });
  assert.equal(bundle.name, f.name);
  assert.equal(metadata.source_commit, f.commit);
  const invalid = spawnSync(process.execPath, [alias], { env: f.env, encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /用法/);
});
