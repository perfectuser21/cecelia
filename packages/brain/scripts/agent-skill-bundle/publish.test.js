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

test('作为模块导入时不执行发布，即使 argv 指向不存在的文件', async t => {
  const f = await fixture(t);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('./publish.js', import.meta.url).href)})`, path.join(f.dir, 'nonexistent')], { env: f.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '');
});

test('拒绝错误仓库、未合并提交、非法名称和缺失远程跟踪分支', async t => {
  const f = await fixture(t);
  f.git('remote', 'set-url', 'origin', 'https://github.com/other/zenithjoy-skills.git');
  await assert.rejects(publish(f), /origin/);
  f.git('remote', 'set-url', 'origin', 'https://github.com/perfectuser21/zenithjoy-skills.git');
  await fs.writeFile(path.join(f.repo, 'demo', 'SKILL.md'), 'later');
  f.git('add', '.'); f.git('commit', '-qm', 'unmerged');
  await assert.rejects(publish({ ...f, commit: f.git('rev-parse', 'HEAD') }), /Git/);
  await assert.rejects(publish({ ...f, name: '../demo' }), /格式/);
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  await assert.rejects(publish(f), /Git/);
  assert.deepEqual(await fs.readdir(f.root), []);
});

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
