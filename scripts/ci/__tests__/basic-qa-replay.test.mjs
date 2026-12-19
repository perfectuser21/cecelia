import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const cli = fileURLToPath(new URL('../qa-replay.mjs', import.meta.url));
const image = 'sha256:' + 'b'.repeat(64);

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'qa-shadow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), fixture = join(root, 'fixture.cjs');
  mkdirSync(repo);
  const env = { PATH: root + ':' + process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  function commit(value) {
    writeFileSync(join(repo, 'input'), value);
    git('add', 'input');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  }
  const base = commit('base'), head = commit('head');
  const source = 'throw Error("不得在宿主执行")';
  writeFileSync(fixture, source);
  const hash = createHash('sha256').update(source).digest('hex');
  writeFileSync(join(root, 'docker'), `#!/bin/sh
echo "$@" >> "$HOME/calls"
[ "$1" = run ] || exit 0
echo private-output
read -r fixture || exit 125
case "$(tar -xOf - input)" in
base) exit "$BASE_RESULT" ;;
head) exit "$HEAD_RESULT" ;;
*) exit 125 ;;
esac
`, { mode: 0o700 });
  const run = (baseCode, headCode, patch = {}) => {
    const args = [base, head, fixture, hash, image];
    Object.assign(args, patch);
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8',
      env: { ...env, BASE_RESULT: String(baseCode), HEAD_RESULT: String(headCode) } });
    assert.doesNotMatch(result.stdout + result.stderr, /private-output/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.shadow, true);
    assert.equal(result.status, report.outcome === 'reproduced_change' ? 0 : 1);
    return report;
  };
  return { run, base, head, hash, repo, root };
}

test('影子回放用同一镜像隔离两个快照，只报告固定输入与观察结果', t => {
  const { run, base, head, hash, root } = setup(t);
  assert.deepEqual(run(42, 0), { shadow:true, base, head, image, fixture_sha256:hash,
    base_exit:42, head_exit:0, outcome:'reproduced_change' });
  const calls = readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(row => row.startsWith('run '));
  assert.equal(calls.length, 2);
  for (const row of calls) {
    for (const flag of [image, '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--user=65534:65534', '--security-opt=no-new-privileges', '--rm']) assert.ok(row.includes(flag));
    assert.doesNotMatch(row, /--mount|--volume|--privileged/);
  }
});

test('双失败、未复现、环境失败、无有效归档均不认定可复现变化', t => {
  const { run } = setup(t);
  assert.equal(run(1, 0).outcome, 'environment_error');
  assert.equal(run(42, 1).outcome, 'environment_error');
  assert.equal(run(42, 42).outcome, 'both_failed');
  assert.equal(run(0, 0).outcome, 'baseline_not_reproduced');
  assert.equal(run(42, 125).outcome, 'environment_error');
  assert.equal(run(42, 0, { 1: 'f'.repeat(40) }).outcome, 'environment_error');
});

test('拒绝不匹配的夹具、镜像选项、同版本以及工作区内夹具', t => {
  const { run, base, repo, root } = setup(t);
  const path = join(repo, 'fixture.cjs');
  writeFileSync(path, readFileSync(join(root, 'fixture.cjs')));
  for (const patch of [{ 3:'e'.repeat(64) }, { 4:'--privileged' }, { 1:base }, { 2:path }, { 0:'HEAD' }]) {
    assert.equal(run(42, 0, patch).outcome, 'environment_error');
  }
  assert.throws(() => readFileSync(join(root, 'calls')), {code:'ENOENT'});
});

test('归档失败时不运行容器，容器客户端中断时仅清理本次命名实例', t => {
  const { run, root } = setup(t);
  const shim = join(root, 'git'), calls = join(root, 'calls');
  const git = execFileSync('sh', ['-c', 'command -v git'], {encoding:'utf8'}).trim();
  writeFileSync(shim, `#!/bin/sh
if [ "$2" = archive ]; then exit 17; fi
exec "${git}" "$@"
`, {mode:0o700});
  assert.equal(run(42, 0).outcome, 'environment_error');
  assert.throws(() => readFileSync(calls), {code:'ENOENT'});
  rmSync(shim);
  writeFileSync(join(root, 'docker'), `#!/bin/sh
echo "$@" >> "$HOME/calls"
if [ "$1" = run ]; then kill -TERM $$; fi
`);
  assert.equal(run(42, 0).outcome, 'environment_error');
  const [start, cleanup] = readFileSync(calls, 'utf8').trim().split('\n');
  const name = start.match(/--name (qa-shadow-[a-f0-9-]+)/)[1];
  assert.equal(cleanup, 'kill ' + name);
});
