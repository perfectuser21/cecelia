import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { load } from 'js-yaml';

const run = promisify(execFile);
const sha = 'a'.repeat(40);
const workflow = load(await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));

test('主线 Brain 发布结算后必须请求同版本 Director，拒绝旧版本回执', async t => {
  const root = await mkdtemp(join(tmpdir(), 'director-ci-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'scripts/ci'), { recursive: true });
  await symlink(import.meta.dirname, join(root, 'scripts/deploy'));
  await writeFile(join(root, 'scripts/ci/run-brain-deploy.sh'), 'echo brain > settled\n');
  const events = [];
  let actual = sha;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    events.push([await readFile(join(root, 'settled'), 'utf8'), req.method, req.url, JSON.parse(body)]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'verified', target_sha: sha, director_sha: actual }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { PATH: process.env.PATH, GITHUB_SHA: sha, RUNNER_TEMP: root,
    DEPLOY_TOKEN: 'fixture', BRAIN_URL: 'http://127.0.0.1:' + server.address().port };
  async function deploy() {
    for (const step of workflow.jobs['brain-deploy'].steps) {
      if (step.run) await run('bash', ['-eo', 'pipefail', '-c', step.run], { cwd: root, env });
    }
  }
  await deploy();
  assert.deepEqual(events, [['brain\n', 'POST', '/api/brain/deploy', { mode: 'director', sha }]]);
  actual = 'b'.repeat(40);
  await assert.rejects(deploy());
});

test('拒绝未结算、运行身份错配或宿主回执错误', async () => {
  const { releaseDirector } = await import('../../packages/brain/src/lib/director-release.js');
  const env = { GIT_SHA: sha, ENV_REGION: 'us' };
  let receipt = null;
  let calls = 0;
  const loadRuntime = async () => ({ createRuntime: () => ({ ledger: { settlement: () => receipt } }) });
  const state = { status: 'success' };
  const options = { env, loadRuntime, publish: () => { calls++; return 'b'.repeat(40); } };
  await assert.rejects(releaseDirector(sha, state, options), /未结算/);
  receipt = { outcome: 'success', git_sha: sha };
  await assert.rejects(releaseDirector('b'.repeat(40), state, options), /现役不符/);
  await assert.rejects(releaseDirector(sha, { status: 'running' }, options), /现役不符/);
  assert.equal(calls, 0);
  await assert.rejects(releaseDirector(sha, state, options), /版本不符/);
  const result = await releaseDirector(sha, state, { ...options, publish: target => target });
  assert.equal(result.director_sha, sha);
});

test('无关改动不触发发布，传递依赖变更触发，重启失败切回原目录且拒绝降级', async t => {
  const { directorChanged } = await import('../../packages/brain/src/lib/director-inputs.js');
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'director-host-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = async (...args) => (await run('git', args, { cwd, env })).stdout.trim();
  await git('init', '-b', 'main');
  await git('config', 'user.name', 'fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  const workspace = 'packages/mcp-readonly';
  const lock = { packages: { [workspace]: { dependencies: { direct: '1' } },
    'node_modules/direct': { dependencies: { indirect: '1' } }, 'node_modules/indirect': { version: '1' } } };
  await mkdir(join(cwd, workspace), { recursive: true });
  await writeFile(join(cwd, 'package.json'), '{}');
  await writeFile(join(cwd, workspace, 'package.json'), '{}');
  async function commit() {
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify(lock));
    await git('add', 'package.json', 'package-lock.json', workspace);
    await git('commit', '-m', 'test: isolated release');
    return git('rev-parse', 'HEAD');
  }
  const base = await commit();
  lock.packages['node_modules/unrelated'] = { version: '1' };
  const unrelated = await commit();
  assert.equal(directorChanged(base, unrelated, cwd), false);
  lock.packages['node_modules/indirect'].version = '2';
  const head = await commit();
  assert.equal(directorChanged(unrelated, head, cwd), true);
  await git('update-ref', 'refs/remotes/origin/main', head);
  const releases = join(cwd, 'releases');
  const current = join(cwd, 'current');
  await mkdir(join(releases, base), { recursive: true });
  await symlink(join(releases, base), current);
  const script = `
    source "$1"
    current="$PWD/current"
    releases="$PWD/releases"
    if command -v gmv >/dev/null; then mv() { gmv "$@"; }; fi
    timeout() { test "$2" = npm; }
    systemctl() { readlink "$current" >> restarts; [[ "$(readlink "$current")" != "$failed" ]]; }
    ready() { [[ "$(readlink "$current")" == "$1" ]]; }
    release "$2"
  `;
  const deploy = (target, failed = '') => run('bash', ['-c', script, 'fixture',
    join(import.meta.dirname, 'director-host.sh'), target], { cwd, env: { ...env, failed } });
  await assert.rejects(deploy(head, join(releases, head)));
  assert.equal(await readlink(current), join(releases, base));
  assert.equal(await readFile(join(cwd, 'restarts'), 'utf8'), join(releases, head) + '\n' + join(releases, base) + '\n');
  await deploy(head);
  await deploy(head);
  assert.equal(await readlink(current), join(releases, head));
  assert.equal((await readFile(join(cwd, 'restarts'), 'utf8')).trim().split('\n').length, 3);
  await writeFile(join(current, 'package-lock.json'), '{}');
  await assert.rejects(deploy(head));
  await git('checkout', '--detach', base);
  await assert.rejects(deploy(base));
  assert.equal(await readlink(current), join(releases, head));
});

test('前次漏发后无关推送仍向发布入口核对，并拒绝与目标输入不同的等价回执', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'director-gap-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = async (...args) => (await run('git', ['-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
  await git('init', '-b', 'main');
  const workspace = 'packages/mcp-readonly';
  await mkdir(join(cwd, workspace), { recursive: true });
  await writeFile(join(cwd, 'package.json'), '{}');
  await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ packages: { [workspace]: {} } }));
  async function commit(path, value) {
    await writeFile(join(cwd, path), value);
    await git('add', '.');
    await git('commit', '-m', 'test: release input');
    return git('rev-parse', 'HEAD');
  }
  const old = await commit(workspace + '/director.js', 'v1');
  const missed = await commit(workspace + '/director.js', 'v2');
  const target = await commit('unrelated', 'test');
  const requests = [];
  let receipt = { status: 'verified', target_sha: target, director_sha: target };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    if (requests.length === 1) res.writeHead(503);
    res.end(JSON.stringify(receipt));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const deploy = () => run(process.execPath, [join(import.meta.dirname, 'director-ci.mjs')], {
    cwd, env: { PATH: process.env.PATH, DEPLOY_TOKEN: 'fixture', BEFORE_SHA: missed,
      BRAIN_URL: 'http://127.0.0.1:' + server.address().port, GITHUB_SHA: target },
  });
  await deploy();
  assert.equal(requests.length, 2, '无关推送必须核对现役版本并重试短暂失败');
  assert.deepEqual(requests[1], { mode: 'director', sha: target });
  receipt = { status: 'equivalent', target_sha: target, director_sha: old };
  await assert.rejects(deploy());
  receipt.director_sha = missed;
  await deploy();
});
