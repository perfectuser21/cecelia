import assert from 'node:assert/strict';
import {chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync,
  readFileSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {nativeWorktreeFixture, WORKTREE_MANAGE} from './fixtures/native-worktree-fixture.mjs';

function dailyFixture(t) {
  const f = nativeWorktreeFixture();
  t.after(f.dispose);
  f.git('remote', 'add', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  const source = resolve(WORKTREE_MANAGE, '../../../ops');
  const ops = join(f.repo, 'scripts/ops');
  mkdirSync(ops, {recursive: true});
  copyFileSync(join(source, 'janitor-effects.sh'), join(ops, 'janitor-effects.sh'));
  const root = join(f.home, 'private/tmp');
  mkdirSync(root, {recursive: true});
  symlinkSync(root, join(f.home, 'tmp'));
  const entry = join(ops, 'janitor.sh');
  writeFileSync(entry, readFileSync(join(source, 'janitor.sh'), 'utf8').replaceAll('/tmp', '$HOME/tmp'));
  const env = join(f.base, 'offline.sh');
  writeFileSync(env, `
npm() { return 1; }
brew() { return 1; }
docker() { return 1; }
curl() { return 1; }
gh() { return 1; }
`);
  const run = (...args) => f.run('/bin/bash', [entry, '--mode', 'daily', ...args],
    {BASH_ENV: env, DISK_PCT: '1'});
  const file = (name, days = 5) => {
    const path = join(root, name);
    writeFileSync(path, name);
    const time = Date.now() / 1000 - days * 86400;
    utimesSync(path, time, time);
    return path;
  };
  return {f, root, run, file};
}

test('daily 穿透目录软链只清理符合各自时间窗口的直接日志，预览和执行去重一致', t => {
  const {f, root, run, file} = dailyFixture(t);
  const stale = [file('cecelia-a b\nc.log'), file('cecelia-err.1', 2.5),
    file('cecelia-out.2', 2.5), file('cecelia-out.old.log'), file('cecelia-err.new.log', 2.5)];
  const nested = join(root, 'random-old-directory');
  mkdirSync(nested);
  const keep = [file('cecelia-fresh.log', 2.5), file('cecelia-err.today', 0.5),
    file('cecelia-out.today', 0.5), file('cecelia-other.txt'), file('other.log'),
    file('random-old-directory/cecelia-child.log'), file('cecelia-linked.log'), file('cecelia-open.log')];
  utimesSync(nested, 1, 1);
  const fd = openSync(keep.at(-1), 'a');
  t.after(() => closeSync(fd));
  linkSync(keep.at(-2), join(root, 'hard'));
  const soft = join(root, 'cecelia-soft.log'), fifo = join(root, 'cecelia-pipe.log');
  symlinkSync(keep[3], soft);
  assert.equal(f.run('mkfifo', [fifo]).status, 0);
  utimesSync(fifo, 1, 1);
  for (const [args, count] of [[['--dry-run'], '5 个日志 / 清理 0'], [[], '5 个日志 / 清理 5'], [[], '0 个日志 / 清理 0']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stderr, /syntax error|表达式/);
    assert.ok(result.stdout.includes('检测 ' + count), result.stdout);
    for (const path of stale) assert.equal(existsSync(path), args.length > 0, path);
    for (const path of [...keep, soft, fifo]) assert.ok(existsSync(path), path);
  }
});

test('daily 无法核实占用时保留文件，预览与执行均报告步骤失败', t => {
  const {f, file, run} = dailyFixture(t);
  const target = file('cecelia-check.log');
  const probe = join(f.bin, 'lsof');
  writeFileSync(probe, '#!/bin/sh\nexit 1\n');
  chmodSync(probe, 0o755);
  for (const args of [['--dry-run'], []]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /\[FAIL\] 步骤2/);
    assert.doesNotMatch(result.stdout, /清扫完成|dry-run 完成/);
    assert.ok(existsSync(target));
    assert.match(readFileSync(join(f.home, 'janitor-ledger.csv'), 'utf8').trim().split('\n').at(-1), /步骤2/);
  }
});

test('daily 删除失败时只计实际删除数，文件仍在', t => {
  const {root, file, run} = dailyFixture(t);
  const target = file('cecelia-unlink.log');
  chmodSync(root, 0o555);
  try {
    const result = run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /\[FAIL\] 步骤2/);
    assert.match(result.stdout, /检测 1 个日志 \/ 清理 0 .*错误 1/);
    assert.ok(existsSync(target));
  } finally {
    chmodSync(root, 0o755);
  }
});

test('daily 按实际结果统计开发残留和会话，不将卷用量变化算成释放量', t => {
  const {f, run} = dailyFixture(t);
  const projects = join(f.home, '.claude/projects');
  mkdirSync(projects, {recursive: true});
  const stale = [join(f.repo, '.prd-a\nb'), join(projects, 'a\nb.jsonl')];
  for (const path of stale) {
    writeFileSync(path, '旧记录');
    utimesSync(path, 1, 1);
  }
  for (const [args, cleaned] of [[['--dry-run'], 0], [[], 1]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(result.stdout.includes('检测 1 个残留文件 / 清理 ' + cleaned), result.stdout);
    assert.ok(result.stdout.includes('检测 1 个 JSONL 文件 / 清理 ' + cleaned), result.stdout);
    assert.doesNotMatch(result.stdout, /释放:/);
    assert.match(result.stdout, /当前:/);
    for (const path of stale) assert.equal(existsSync(path), cleaned === 0);
  }
});

test('daily 会话和开发残留删除失败时不把检测数当成清理数', t => {
  const {f, run} = dailyFixture(t);
  const projects = join(f.home, '.claude/projects');
  mkdirSync(projects, {recursive: true});
  const paths = [join(f.repo, '.dod-old'), join(projects, 'old.jsonl')];
  for (const path of paths) {
    writeFileSync(path, '保留');
    utimesSync(path, 1, 1);
  }
  try {
    for (const dir of [projects, f.repo]) chmodSync(dir, 0o555);
    const result = run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /\[FAIL\] 步骤3: 检测 1 个 JSONL 文件 \/ 清理 0/);
    assert.match(result.stdout, /\[FAIL\] 步骤7: 检测 1 个残留文件 \/ 清理 0/);
    for (const path of paths) assert.ok(existsSync(path));
  } finally {
    for (const dir of [projects, f.repo]) chmodSync(dir, 0o755);
  }
});
