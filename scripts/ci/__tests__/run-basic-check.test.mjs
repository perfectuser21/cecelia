import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, existsSync, rmSync, mkdirSync, copyFileSync, writeFileSync, realpathSync, readFileSync, readdirSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const runner = new URL('../run-basic-check.mjs', import.meta.url).href;
const cli = new URL('../run-basic-check.mjs', import.meta.url);

test('现行scripts检查实际运行防复活守卫的测试注册回归', () => {
  const result = spawnSync(process.execPath, [cli.pathname, '--list', 'scripts'], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const steps = JSON.parse(result.stdout);
  assert.ok(steps.some(step => step.command === 'node' && step.args.includes('--test')
    && step.args.includes('scripts/ci/__tests__/basic-test-registration.test.mjs')));
});

test('未知组件不能无操作成功', () => {
  for (const component of ['unknown-component', 'android']) {
    const result = spawnSync(process.execPath, [cli.pathname, component], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, component);
    assert.match(result.stderr, /未知 CI 组件/);
  }
});

test('可以列出真实组件检查命令，单测直接运行而不解析日志', () => {
  const result = spawnSync(process.execPath, [cli.pathname, '--list', 'brain-unit', '1'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const steps = JSON.parse(result.stdout);
  assert.ok(steps.length > 0);
  assert.ok(steps.some(step => step.args.includes('--shard=1/6')));
  assert.ok(steps.every(step => !step.args.some(arg => /treating as success|grep.*passed/.test(arg))));
});

function fixture(source, directory) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runSteps } from ${JSON.stringify(runner)};
    const code = runSteps(${source}, { cwd: ${JSON.stringify(directory)}, stdio: 'pipe' });
    process.exitCode = code;
  `], { encoding: 'utf8' });
}

function command(source) {
  return JSON.stringify({ command: process.execPath, args: ['-e', source] });
}

test('真实子进程正常完成才能通过', () => {
  const result = fixture(`[${command('console.log("Tests 1 passed")')}]`, tmpdir());
  assert.equal(result.status, 0, result.stderr);
});

test('通过摘要后发生未处理异常仍然失败', () => {
  const result = fixture(`[${command('console.log("Tests 1 passed"); throw Error("teardown failed")')}]`, tmpdir());
  assert.equal(result.status, 1);
  assert.match(result.stderr, /teardown failed/);
});

test('保留真实失败码并停止后续检查', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ci-basic-exit-'));
  try {
    const marker = join(directory, 'must-not-run');
    const result = fixture(`[${command('process.exit(23)')}, ${command(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)}]`, directory);
    assert.equal(result.status, 23, result.stderr);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('进程被信号终止不能通过', () => {
  const result = fixture(`[${command('process.kill(process.pid, "SIGTERM")')}]`, tmpdir());
  assert.notEqual(result.status, 0);
});

test('命令不存在必须失败', () => {
  const result = fixture('[{"command":"cecelia-nonexistent-ci-command","args":[]}]', tmpdir());
  assert.notEqual(result.status, 0);
});

test('空检查集合必须失败', () => {
  const result = fixture('[]', tmpdir());
  assert.notEqual(result.status, 0);
});





function isolatedScriptList(t, withFile) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ci-script-list-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ci = join(directory, 'scripts/ci');
  mkdirSync(join(ci, '__tests__'), { recursive: true });
  for (const name of ['run-basic-check.mjs', 'ops-checks.mjs', 'collect-scoped-tests.mjs']) copyFileSync(new URL(`../${name}`, import.meta.url), join(ci, name));
  if (withFile) writeFileSync(join(ci, '__tests__/basic-real.test.mjs'), "import {test} from 'node:test'; test('real', () => {});");
  return { directory, ci, run: () => spawnSync(process.execPath, [join(ci, 'run-basic-check.mjs'), '--list', 'scripts'], { encoding: 'utf8' }) };
}

test('Node测试发现拒绝伪装成.test.mjs的目录，不能把未证明的递归测试交给Node', t => {
  const f = isolatedScriptList(t, true);
  mkdirSync(join(f.ci, '__tests__/basic-fake.test.mjs'));
  writeFileSync(join(f.ci, '__tests__/basic-fake.test.mjs/nested.test.mjs'), 'throw new Error("must not execute");');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /普通文件|regular file/);
});

test('Node测试发现集合为空必须失败，不能退回默认递归发现或空成功', t => {
  const f = isolatedScriptList(t, false);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /集合为空|empty/);
});

test('迁后的开发工具由实际scripts CI执行，失败不能继续事实检查', t => {
  const f = isolatedScriptList(t, true);
  mkdirSync(join(f.directory, 'scripts/dev'), {recursive: true});
  writeFileSync(join(f.directory, 'scripts/dev/check.mjs'), 'throw Error("private dev guard failure");');
  const planned = f.run();
  assert.equal(planned.status, 0, planned.stderr);
  const steps = JSON.parse(planned.stdout).filter(step => step.args.includes('scripts/dev/check.mjs'));
  assert.equal(steps.length, 1, '迁后的守卫和worktree真实回归必须被CI执行一次');
  const marker = join(f.directory, 'must-not-run');
  const result = fixture(JSON.stringify([...steps, {command: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`]}]), f.directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /private dev guard failure/);
  assert.equal(existsSync(marker), false);
});

const smokeSafetyDirectory = 'packages/brain/scripts/smoke/__tests__';
function isolatedBrainSafety(t) {
  const f = isolatedScriptList(t, false);
  mkdirSync(join(f.directory, 'packages/brain/scripts/fleet-worker'), { recursive: true });
  writeFileSync(join(f.directory, 'packages/brain/scripts/fleet-worker/private.test.sh'), 'exit 0\n');
  const suite = join(f.directory, smokeSafetyDirectory);
  mkdirSync(suite, { recursive: true });
  const list = (shard = '6') => spawnSync(process.execPath,
    [join(f.ci, 'run-basic-check.mjs'), '--list', 'brain-unit', shard], { encoding: 'utf8' });
  const run = steps => {
    const env = { ...process.env };
    // 子Node --test是独立真实执行，不能继承当前test runner的进程上下文。
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ['--input-type=module', '-e', `
      const {runSteps} = await import(${JSON.stringify(new URL(`file://${join(f.ci, 'run-basic-check.mjs')}`).href)});
      process.exitCode = runSteps(${JSON.stringify(steps)}, {stdio: 'pipe'});
    `], { cwd: f.directory, encoding: 'utf8', env });
  };
  return { ...f, suite, list, run };
}

test('Brain六分片只在第六片显式执行全部顶层Smoke安全测试各一次，不递归fixtures', t => {
  const f = isolatedBrainSafety(t);
  const marker = join(f.directory, 'executed');
  for (const name of ['z.node-test.mjs', 'a.node-test.mjs']) writeFileSync(join(f.suite, name),
    `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, '${name}\\n');\n`);
  mkdirSync(join(f.suite, 'fixtures'));
  writeFileSync(join(f.suite, 'fixtures/nested.node-test.mjs'), 'throw Error("fixture must not execute");');
  writeFileSync(join(f.suite, 'unrelated.test.js'), 'throw Error("unselected test must not execute");');
  const suites = [];
  for (let shard = 1; shard <= 6; shard++) {
    const result = f.list(String(shard));
    assert.equal(result.status, 0, result.stderr);
    const steps = JSON.parse(result.stdout);
    assert.equal(steps.length, [1, 6].includes(shard) ? 2 : 1);
    assert.ok(steps.at(-1).args.includes(`--shard=${shard}/6`));
    suites.push(...steps.filter(step => step.command === 'node' && step.args[0] === '--test'));
  }
  assert.equal(suites.length, 1, 'Safety suite must run once across the six Brain shards');
  assert.deepEqual(suites[0].args, ['--test', `${smokeSafetyDirectory}/a.node-test.mjs`, `${smokeSafetyDirectory}/z.node-test.mjs`]);
  const result = f.run(suites);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n').sort(), ['a.node-test.mjs', 'z.node-test.mjs']);
});

test('Brain Smoke安全测试集合为空时拒绝，不以Node默认发现替代', t => {
  const f = isolatedBrainSafety(t);
  writeFileSync(join(f.suite, 'unrelated.test.js'), 'throw Error("unselected");');
  const result = f.list();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /集合为空|empty/);
});

for (const kind of ['directory', 'symlink']) test(`Brain Smoke安全测试拒绝伪装入口：${kind}`, t => {
  const f = isolatedBrainSafety(t);
  writeFileSync(join(f.suite, 'real.node-test.mjs'), '');
  const fake = join(f.suite, 'fake.node-test.mjs');
  if (kind === 'directory') mkdirSync(fake);
  else symlinkSync(join(f.suite, 'real.node-test.mjs'), fake);
  const result = f.list();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /普通文件|regular file/);
});

test('Brain实际发现的Smoke安全测试失败时传播失败并停止后续检查', t => {
  const f = isolatedBrainSafety(t);
  writeFileSync(join(f.suite, 'failure.node-test.mjs'), 'throw Error("private safety assertion failed");');
  const planned = f.list();
  assert.equal(planned.status, 0, planned.stderr);
  const safety = JSON.parse(planned.stdout).filter(step => step.command === 'node' && step.args[0] === '--test');
  assert.equal(safety.length, 1, 'discovered safety tests must enter the real Brain command chain');
  const marker = join(f.directory, 'must-not-run');
  const result = f.run([...safety, { command: process.execPath, args: ['-e',
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] }]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /private safety assertion failed/);
  assert.equal(existsSync(marker), false);
});


function executable(path, source) {
  writeFileSync(path, '#!/bin/sh\n' + source);
  chmodSync(path, 0o755);
}

for (const failure of [null, 'lint', 'fleet', 'smoke']) test(`现行owner真实守卫链执行及失败传播：${failure ?? '全部成功'}`, t => {
  const f = isolatedBrainSafety(t);
  writeFileSync(join(f.ci, '__tests__/basic-real.test.mjs'), '');
  const marker = join(f.directory, 'guard-events');
  const bin = join(f.directory, 'bin');
  mkdirSync(bin);
  executable(join(bin, 'npm'), 'printf "lint\\n" >> "$CI_GUARD_EVENTS"\nexit ' + (failure === 'lint' ? 23 : 0) + '\n');
  executable(join(bin, 'npx'), 'printf "vitest:%s\\n" "$*" >> "$CI_GUARD_EVENTS"\n');
  writeFileSync(join(f.directory, 'packages/brain/scripts/fleet-worker/private.test.sh'),
    'printf "fleet\\n" >> "$CI_GUARD_EVENTS"\nexit ' + (failure === 'fleet' ? 29 : 0) + '\n');
  writeFileSync(join(f.suite, 'real.node-test.mjs'),
    `import {appendFileSync} from 'node:fs'; appendFileSync(process.env.CI_GUARD_EVENTS, 'smoke\\n'); ${failure === 'smoke' ? "throw Error('safety chain failed');" : ''}`);
  const env = {...process.env, PATH: bin + ':' + process.env.PATH, CI_GUARD_EVENTS: marker};
  delete env.NODE_TEST_CONTEXT;
  const run = shard => spawnSync(process.execPath, [join(f.ci, 'run-basic-check.mjs'), 'brain-unit', String(shard)],
    {cwd: f.directory, encoding: 'utf8', env});
  if (failure) {
    const owner = failure === 'lint' ? 'scripts' : 'brain-unit';
    const ownerShard = failure === 'fleet' ? '1' : '6';
    const result = spawnSync(process.execPath, [join(f.ci, 'run-basic-check.mjs'), owner, ownerShard], {cwd: f.directory, encoding: 'utf8', env});
    assert.equal(result.status, failure === 'lint' ? 23 : failure === 'fleet' ? 29 : 1, result.stdout + result.stderr);
    const events = readFileSync(marker, 'utf8').trim().split('\n');
    assert.deepEqual(events, failure === 'lint' ? ['lint'] : failure === 'fleet' ? ['fleet'] : ['smoke']);
  } else {
    for (let shard = 1; shard <= 6; shard++) {
      const result = run(shard);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const events = readFileSync(marker, 'utf8').trim().split('\n');
      assert.equal(events.filter(x => x === 'lint').length, 0);
      assert.equal(events.filter(x => x === 'fleet').length, 1);
      assert.equal(events.filter(x => x === 'smoke').length, shard < 6 ? 0 : 1);
    }
    const vitest = readFileSync(marker, 'utf8').trim().split('\n').filter(x => x.startsWith('vitest:'));
    assert.equal(vitest.length, 6);
    for (let shard = 1; shard <= 6; shard++) assert.ok(vitest[shard - 1].includes(`--shard=${shard}/6`));
  }
});

for (const failure of [false, true]) test(`安装器经真实第一片CLI和GP Vitest只执行一次：${failure ? '退出29阻断' : '成功'}`, t => {
  const f = isolatedBrainSafety(t);
  const fleet = join(f.directory, 'packages/brain/scripts/fleet-worker');
  const sourceFleet = new URL('../../../packages/brain/scripts/fleet-worker/', import.meta.url);
  for (const name of readdirSync(sourceFleet)) {
    if (/\.(cjs|json)$/.test(name) || name === 'install-fleet-worker.sh') {
      copyFileSync(new URL(name, sourceFleet), join(fleet, name));
    }
  }
  rmSync(join(fleet, 'private.test.sh'));
  const gp = 'tests/gp/f1/step3-installer-ships-worker-runtime.test.js';
  mkdirSync(join(f.directory, 'tests/gp/f1'), { recursive: true });
  copyFileSync(new URL(`../../../${gp}`, import.meta.url), join(f.directory, gp));
  symlinkSync(new URL('../../../node_modules', import.meta.url).pathname, join(f.directory, 'node_modules'), 'dir');
  symlinkSync(new URL('../../../packages/brain/src', import.meta.url).pathname, join(f.directory, 'packages/brain/src'), 'dir');
  const marker = join(f.directory, 'installer-events');
  writeFileSync(join(fleet, 'install-fleet-worker.test.sh'),
    '# installed_orchestrator_runner: scheduling fixture; installer behavior has its own shell suite\n' +
    'printf "installer\\n" >> "$CI_GUARD_EVENTS"\nprintf "PASS: Fleet Worker installer behavioral contract\\n"\nexit ' + (failure ? 29 : 0) + '\n');
  writeFileSync(join(f.suite, 'real.node-test.mjs'),
    "import {appendFileSync} from 'node:fs'; appendFileSync(process.env.CI_GUARD_EVENTS, 'smoke\\n');\n");
  const config = join(f.directory, 'vitest.config.mjs');
  writeFileSync(config, `export default ${JSON.stringify({root: f.directory,
    test: {include: [gp], pool: 'forks', maxWorkers: 1, minWorkers: 1}})};\n`);
  const bin = join(f.directory, 'bin');
  mkdirSync(bin);
  executable(join(bin, 'npm'), 'exit 0\n');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  executable(join(bin, 'npx'), 'printf "vitest\\n" >> "$CI_GUARD_EVENTS"\nexec ' +
    [process.execPath, new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url).pathname,
      'run', '--config', config]
      .map(quote).join(' ') + '\n');
  const env = {...process.env, PATH: bin + ':' + process.env.PATH, CI_GUARD_EVENTS: marker};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(f.ci, 'run-basic-check.mjs'), 'brain-unit', '1'],
    {cwd: f.directory, encoding: 'utf8', env, timeout: 30000});
  assert.equal(result.status, failure ? 29 : 0, result.stdout + result.stderr);
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n'),
    failure ? ['installer'] : ['installer', 'vitest']);
});

test('全部额外检查各有唯一owner且第三片仅运行自身Vitest', async () => {
  const {commandsFor} = await import(runner);
  const all = ['scripts', 'ops'].flatMap(component => commandsFor(component));
  for (let shard = 1; shard <= 6; shard++) all.push(...commandsFor('brain-unit', shard));
  assert.equal(all.filter(step => step.command === 'npm' && step.args.join(' ') === 'run lint').length, 1);
  assert.ok(commandsFor('scripts').some(step => step.command === 'npm' && step.args.includes('lint')));
  assert.equal(commandsFor('brain-unit', 3).length, 1);
  const fleet = readdirSync(new URL('../../../packages/brain/scripts/fleet-worker/', import.meta.url))
    .filter(name => name.endsWith('.test.sh'));
  for (const name of fleet) assert.equal(all.filter(step => step.args.includes(`packages/brain/scripts/fleet-worker/${name}`)).length, 1);
});


test('F1 real source/runtime/probe regressions are required with the protected image before probe execution', () => {
  const planned = spawnSync(process.execPath, [cli.pathname, '--list', 'brain-integration'], {encoding:'utf8'});
  assert.equal(planned.status,0,planned.stderr);
  const steps=JSON.parse(planned.stdout);
  for(const file of ['packages/brain/src/f1-authority-source/source.integration.mjs','packages/brain/assertions/f1-authority.test.mjs','packages/brain/scripts/f1-authority/probe.integration.mjs']) {
    const selected=steps.filter(step=>step.command==='node'&&step.args.includes('--test')&&step.args.includes(file));
    assert.equal(selected.length,1,file);
  }
  const build=steps.findIndex(step=>step.command==='docker'&&step.args.includes('packages/brain/Dockerfile.f1-qa'));
  const probe=steps.findIndex(step=>step.args.includes('packages/brain/scripts/f1-authority/probe.integration.mjs'));
  assert.ok(build>=0&&build<probe);
});

test('脚本检查实际执行匿名历史回放，输入保持只读，错批次必须被识别', () => {
  const result = spawnSync(process.execPath, [cli.pathname, '--list', 'scripts'], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const steps = JSON.parse(result.stdout).filter(s => s.args.includes('scripts/offline-eval/replay.py'));
  assert.equal(steps.length, 1);
  const [{command, args, cwd}] = steps;
  const history = join(cwd, 'scripts/offline-eval/history.json');
  const before = readFileSync(history);
  const run = spawnSync(command, args, {cwd, encoding: 'utf8'});
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.historical, 3);
  assert.equal(report.reason.identity_mismatch, 1);
  assert.deepEqual(report.changed, []);
  assert.deepEqual(readFileSync(history), before);
  assert.deepEqual(report.regressions, []);
  const data = JSON.parse(before);
  assert.deepEqual(report.grades, data.grades);
  assert.deepEqual(report.grades.scored, {path:'happy', verdict:'pass', reason:'verified_handoff'});
  assert.equal(report.grades.empty.reason, 'zero_records');
  assert.equal(report.grades.recovered.reason, 'verified_retry');
  assert.equal(report.grades.failed.reason, 'failed');
  assert.equal(report.grades.wrong_batch.reason, 'identity_mismatch');
  const root = mkdtempSync(join(tmpdir(), 'offline-ci-'));
  try {
    const dir = 'scripts/offline-eval';
    cpSync(join(cwd, dir), join(root, dir), { recursive: true });
    const copy = join(root, dir, 'history.json');
    const digests = join(root, dir, 'historical-digests.json');
    const reject = input => {
      writeFileSync(copy, JSON.stringify(input));
      const snapshot = [copy, digests].map(p => readFileSync(p));
      const replay = spawnSync(command, args, {cwd: root, encoding: 'utf8'});
      assert.equal(replay.status, 1, replay.stderr);
      assert.deepEqual([copy, digests].map(p => readFileSync(p)), snapshot);
      return replay;
    };
    // 改错预期后，回放仍应从事实独立重算，准确指出哪一条错了。
    const mislabeled = structuredClone(data);
    mislabeled.grades.scored.verdict = 'fail';
    const mismatch = JSON.parse(reject(mislabeled).stdout);
    assert.deepEqual(mismatch.changed, ['scored']);
    assert.deepEqual(mismatch.grades, report.grades);
    // 结论没变，历史来源证据改变也要拒绝。
    data.cases.find(row => row.run === 'recovered').evidence_count++;
    assert.match(reject(data).stderr, /历史来源或评测集核验未通过/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
