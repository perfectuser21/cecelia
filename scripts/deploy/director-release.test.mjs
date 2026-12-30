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
  await writeFile(join(root, 'scripts/ci/run-brain-deploy.sh'), `echo brain > settled
    mkdir -p "$(dirname "$3")"
    echo '{"schema":"brain-deploy-preflight/v1","target_sha":"${sha}","action":"deploy","deploy_required":true}' > "$3"
  `);
  const events = [];
  let actual = sha;
  const f1 = {status:'verified', runtime_sha:sha, revision:sha, digest:'b'.repeat(64)};
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    events.push([await readFile(join(root, 'settled'), 'utf8'), req.method, req.url, JSON.parse(body)]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'verified', target_sha: sha, director_sha: actual, f1 }));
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
  assert.deepEqual(events, [['brain\n', 'POST', '/api/brain/deploy', { mode: 'director', sha, verify_f1:true }]]);
  f1.runtime_sha = 'c'.repeat(40);
  await assert.rejects(deploy());
  f1.runtime_sha = sha;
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
  const old = 'b'.repeat(40);
  assert.deepEqual(await releaseDirector(sha, state, { ...options, publish: () => 'equivalent ' + old }),
    { status: 'equivalent', target_sha: sha, director_sha: old });
  await assert.rejects(releaseDirector(sha, state, { ...options, publish: () => 'equivalent unknown' }));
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
  const inputs = 'packages/brain/src/lib/director-inputs.js';
  await mkdir(join(cwd, 'packages/brain/src/lib'), { recursive: true });
  await writeFile(join(cwd, inputs), await readFile(new URL('../../' + inputs, import.meta.url)));
  await git('add', inputs);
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
  await run('bash', ['-eo', 'pipefail', '-c',
    'git archive "$1" package.json package-lock.json packages/mcp-readonly | tar -xf - -C "$2"',
    'fixture', base, join(releases, base)], { cwd, env });
  await symlink(join(releases, base), current);
  const script = `
    source "$1"
    source "$3"
    current="$PWD/current"
    releases="$PWD/releases"
    if command -v gmv >/dev/null; then mv() { gmv "$@"; }; fi
    timeout() { test "$2" = npm; }
    systemctl() { readlink "$current" >> restarts; [[ "$(readlink "$current")" != "$failed" ]]; }
    ready() { [[ "$1" != "$unhealthy" && "$(readlink "$current")" == "$1" ]]; }
    reconcile "$2"
  `;
  const deploy = (target, failed = '', unhealthy = '') => run('bash', ['-c', script, 'fixture',
    join(import.meta.dirname, 'director-host.sh'), target, join(import.meta.dirname, 'director-reconcile.sh')], { cwd, env: { ...env, failed, unhealthy } });
  await git('checkout', '--detach', unrelated);
  assert.equal((await deploy(unrelated)).stdout.trim(), 'equivalent ' + base);
  assert.equal(await readlink(current), join(releases, base));
  await git('checkout', '--detach', head);
  await assert.rejects(deploy(head, '', join(releases, base)));
  assert.equal(await readlink(current), join(releases, base));
  await mkdir(join(releases, head));
  await assert.rejects(deploy(head, join(releases, head)));
  assert.equal(await readlink(current), join(releases, base));
  assert.equal(await readFile(join(cwd, 'restarts'), 'utf8'), join(releases, head) + '\n' + join(releases, base) + '\n');
  assert.equal((await deploy(head)).stdout.trim(), head);
  assert.equal((await deploy(head)).stdout.trim(), head);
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
  const deploy = (...args) => run(process.execPath, [join(import.meta.dirname, 'director-ci.mjs'), ...args], {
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
  const report = join(cwd, 'report.json');
  const preflight = { schema: 'brain-deploy-preflight/v1', target_sha: target,
    action: 'no_brain_change', deploy_required: false, actual_runtime_sha: missed,
    baseline_tree_hash: 'c'.repeat(64), target_tree_hash: 'c'.repeat(64) };
  await writeFile(report, JSON.stringify(preflight));
  receipt = { status: 'verified', target_sha: missed, director_sha: missed };
  await deploy(report);
  assert.deepEqual(requests.at(-1), { mode: 'director', sha: missed });
  await writeFile(report, JSON.stringify({ ...preflight, actual_runtime_sha: old }));
  await assert.rejects(deploy(report));
  assert.equal(requests.length, 5);
});

test('Director 遇真实结算锁争用，释放后核对结算并只发布一次', async t => {
  const { setup, sha: target } = await import('../__tests__/fixtures/deploy-settlement-process.mjs');
  const { releaseDirector } = await import('../../packages/brain/src/lib/director-release.js');
  const runtime = await setup(t);
  const busy = Promise.withResolvers();
  const ledger = { async settlement(value) {
    try { return await runtime.ledger.settlement(value); }
    catch (error) { busy.resolve(error.code); throw error; }
  } };
  const published = [];
  let result;
  await runtime.store.withLock(async () => {
    result = releaseDirector(target, { status: 'idle' }, {
      env: { GIT_SHA: target, ENV_REGION: 'us' },
      loadRuntime: async () => ({ createRuntime: () => ({ ledger }) }),
      publish(value) { published.push(value); return value; },
    });
    assert.equal(await Promise.race([busy.promise, result]), 'IMAGE_RETENTION_BUSY');
    assert.deepEqual(published, []);
  });
  assert.equal((await result).director_sha, target);
  assert.deepEqual(published, [target]);
});

test('持续锁忙有界失败，等待中失权、结算时身份变化或非争用失败均禁止发布', { timeout: 12000 }, async () => {
  const { releaseDirector, directorFailureStage } = await import('../../packages/brain/src/lib/director-release.js');
  for (const fault of ['busy', 'running', 'region', 'sha', 'other']) {
    const state = { status: 'idle' };
    const env = { GIT_SHA: sha, ENV_REGION: 'us' };
    let calls = 0, publishes = 0;
    const ledger = { settlement() {
      calls++;
      if (fault === 'sha') {
        env.GIT_SHA = 'b'.repeat(40);
        return { outcome: 'success', git_sha: sha };
      }
      if (fault === 'running') setImmediate(() => { state.status = 'running'; });
      if (fault === 'region') setImmediate(() => { env.ENV_REGION = 'eu'; });
      throw Object.assign(Error('private'), { code: fault === 'other' ? 'LOCK_IDENTITY_CHANGED' : 'IMAGE_RETENTION_BUSY' });
    } };
    const stage = fault === 'busy' ? 'settlement_busy' : fault === 'other' ? 'settlement' : 'identity';
    await assert.rejects(releaseDirector(sha, state, {
      env, loadRuntime: async () => ({ createRuntime: () => ({ ledger }) }),
      publish() { publishes++; return sha; },
    }), error => directorFailureStage?.(error) === stage);
    assert.equal(publishes, 0);
    if (fault !== 'busy') assert.equal(calls, 1);
  }
});

test('CI 只输出 503 的安全阶段，拒绝透传正文及伪造阶段', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'director-failure-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const report = join(dir, 'report.json');
  await writeFile(report, JSON.stringify({schema:'brain-deploy-preflight/v1',target_sha:sha,action:'deploy',deploy_required:true}));
  const stages = ['settlement_busy', 'host\n::error::secret', ['version']];
  const server = createServer((req, res) => {
    res.writeHead(503);
    res.end(JSON.stringify({ stage: stages.shift(), error: '/private/secret' }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { GITHUB_SHA: sha, DEPLOY_TOKEN: 'secret', BRAIN_URL: 'http://127.0.0.1:' + server.address().port };
  await assert.rejects(run(process.execPath, [join(import.meta.dirname, 'director-ci.mjs'), report], { env }), error => {
    assert.match(error.stderr, /Director 发布被拒绝 503/);
    assert.equal(error.code, 1);
    assert.deepEqual(error.stderr.split('\n').filter(line => line.startsWith('Director 503')), [
      'Director 503 stage=settlement_busy',
      'Director 503 stage=unknown',
      'Director 503 stage=unknown',
    ]);
    assert.doesNotMatch(error.stderr + error.stdout, /secret|private|file:|director-ci\.mjs|stage=version|stage=host/);
    return true;
  });
  const saved = await readFile(report, 'utf8');
  assert.doesNotMatch(saved, /secret|private/);
  const evidence = JSON.parse(saved);
  assert.equal(evidence.stages.director, 'failed');
  assert.equal(evidence.result, 'director_503');
  assert.deepEqual(evidence.director.attempts.map(a => a.http), [503,503,503]);
  assert.deepEqual(evidence.director.attempts.map(a => a.stage), ['settlement_busy','unknown','unknown']);
});

test('备份锁冲突只返回本版本等待标记，其他 flock 错误仍然失败', async () => {
  const script = join(import.meta.dirname, 'director-reconcile.sh');
  const call = code => run('bash', ['-c', `
    source "$1"
    flock() { [[ "$*" == "-E 42 -x -w 90 9" ]] || exit 88; return "$code"; }
    acquire_release_lock "$2"
    echo acquired
  `, 'test', script, sha], { env: { ...process.env, code: String(code) } });
  assert.equal((await call(0)).stdout, 'acquired\n');
  assert.equal((await call(42)).stdout, 'locked ' + sha + '\n');
  await assert.rejects(call(1), error => error.code === 1);
});

test('真实发布入口三次明确未取得宿主锁后可重新核验，普通错误不延长', async t => {
  const { releaseDirector, directorFailureStage } = await import('../../packages/brain/src/lib/director-release.js');
  const dir = await mkdtemp(join(tmpdir(), 'director-host-lock-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const report = join(dir, 'report.json');
  const state = {status:'idle'}, env = {GIT_SHA:sha, ENV_REGION:'us'};
  for (const busy of [true, false]) {
    await writeFile(report, JSON.stringify({schema:'brain-deploy-preflight/v1',target_sha:sha,action:'deploy',deploy_required:true}));
    let calls = 0, reads = 0;
    const ledger = { settlement:async () => { reads++; return {outcome:'success',git_sha:sha}; } };
    const server = createServer(async (req, res) => {
      try {
        const result = await releaseDirector(sha, state, {env, loadRuntime:async()=>({createRuntime:()=>({ledger})}),
          publish:async target => {
            if (++calls > 3) return target;
            if (busy) return 'locked ' + target;
            throw Error('private');
          }});
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(503);
        res.end(JSON.stringify({stage:directorFailureStage(error)}));
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const execute = () => run(process.execPath, [join(import.meta.dirname, 'director-ci.mjs'), report], {
      env:{ GITHUB_SHA:sha, DEPLOY_TOKEN:'fixture', BRAIN_URL:'http://127.0.0.1:' + server.address().port } });
    if (busy) await execute();
    else await assert.rejects(execute(), /Director 发布被拒绝 503/);
    assert.equal(calls, busy ? 4 : 3);
    assert.equal(reads, calls);
  }
});

test('#7625 等锁与实际核验分别计数，重试仍须同版 F1 原件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'director-retry-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const report = join(dir, 'report.json');
  const f1 = {status:'verified', runtime_sha:sha, revision:sha, digest:'b'.repeat(64)};
  let steps;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    assert.deepEqual(JSON.parse(body), {mode:'director', sha, verify_f1:true});
    const stage = steps.shift();
    if (stage === 'disconnect') return res.destroy();
    if (stage === 'ok' || stage === 'missing') {
      res.end(JSON.stringify({status:'verified',target_sha:sha,director_sha:sha,...(stage === 'ok' && {f1})}));
    } else {
      res.writeHead(stage === 'forbidden' ? 403 : 503);
      res.end(JSON.stringify({stage}));
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  // 只省去子进程退避时间，实际入口和 HTTP 请求保持原样。
  const preload = "import timers from 'node:timers/promises';import {syncBuiltinESMExports} from 'node:module';timers.setTimeout=async()=>{};syncBuiltinESMExports()";
  const busy = Array(8).fill('host_busy');
  for (const [sequence, count, pass] of [
    [[...busy, 'f1', 'ok'], 10, true],
    [[...busy, 'disconnect', 'ok'], 10, true],
    [['disconnect', ...busy, 'f1', 'disconnect', 'ok'], 11, false],
    [['f1', ...busy, 'f1', 'f1', 'ok'], 11, false],
    [[...busy, 'forbidden', 'ok'], 9, false],
    [[...busy, 'missing', 'ok'], 9, false],
    [[...Array(20).fill('host_busy'), 'ok'], 20, false],
  ]) {
    steps = [...sequence];
    await writeFile(report, JSON.stringify({schema:'brain-deploy-preflight/v1',target_sha:sha,action:'deploy',deploy_required:true}));
    const result = run(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      join(import.meta.dirname, 'director-ci.mjs'), report, '--verify-f1'], {
      env:{GITHUB_SHA:sha, DEPLOY_TOKEN:'fixture', BRAIN_URL:'http://127.0.0.1:' + server.address().port}});
    if (pass) await result;
    else await assert.rejects(result, error => error.code === 1);
    const evidence = JSON.parse(await readFile(report, 'utf8'));
    assert.equal(evidence.director.attempts.length, count);
    assert.equal(evidence.stages.director, pass ? 'passed' : 'failed');
    assert.deepEqual(evidence.f1, pass ? f1 : {status:'failed'});
  }
});
