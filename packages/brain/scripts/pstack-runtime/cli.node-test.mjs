import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, copyFileSync, readdirSync, symlinkSync, readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

async function expectExit(pid, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await sleep(50);
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'pstack-legacy-'));
  const env = { HOME: home, PATH: process.env.PATH };
  const cwd = join(home, 'work');
  const root = join(home, '.local/state/pstack');
  const id = randomUUID();
  const file = join(root, id + '.json');
  const entry = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  mkdirSync(cwd);
  mkdirSync(root, { recursive: true, mode: 0o700 });

  // 用独立进程持有历史任务的 PID，保留停止请求与锁释放的真实竞态。
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const file = process.argv[1];
    const read = path => JSON.parse(fs.readFileSync(path));
    const timer = setInterval(() => {
      if (!fs.existsSync(file + '.stop') || read(file + '.stop') !== process.pid) return;
      clearInterval(timer);
      fs.writeFileSync(file + '.tmp', JSON.stringify({...read(file), status:'stopped'}), {mode:0o600});
      fs.renameSync(file + '.tmp', file);
      if (read(file + '.lock') === process.pid) fs.unlinkSync(file + '.lock');
    }, 20);
  `, file], { env, cwd });
  t.after(() => {
    if (child.exitCode === null) child.kill();
    rmSync(home, { recursive: true, force: true });
  });
  const state = {
    id, owner: randomUUID(), epoch: '2026-12-21 01:02:03.000123+00', runtime: 'codex',
    lockPid: child.pid, threadId: 'test-thread', status: 'running', updatedAt: new Date().toISOString(),
  };
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  writeFileSync(file + '.lock', String(child.pid), { mode: 0o600 });
  writeFileSync(file + '.flock', '', { mode: 0o600 });
  const cli = async (action, command = entry) =>
    JSON.parse((await promisify(execFile)(process.execPath, [command, action, id], { cwd, env, timeout: 25000 })).stdout);
  return { cli, home, id, env, state, file };
}

test('停止轮询读锁之前监督进程已清锁，仍确认原进程退出', async (t) => {
  const { cli, home, id, env } = await setup(t);
  const file = join(home, '.local/state/pstack', id + '.json');
  const worker = JSON.parse(readFileSync(file + '.lock', 'utf8'));
  const hook = join(home, 'delay.cjs');
  writeFileSync(hook, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    const rename = fs.renameSync;
    // 把停止请求的可见时刻固定在第一次轮询读锁内。
    let publish;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(file + '.stop')}) publish = () => rename(from, to);
      else rename(from, to);
    };
    fs.readFileSync = function(path, ...args) {
      if (path === ${JSON.stringify(file + '.lock')} && publish) {
        publish();
        publish = undefined;
        for (let i = 0; i < 500 && fs.existsSync(path); i++)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        if (fs.existsSync(path)) throw Error('worker_did_not_unlink');
        fs.writeFileSync('observed', '');
      }
      return read.call(this, path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = '--require=' + hook;
  const result = await cli('stop');
  assert.equal(result.status, 'stopped');
  assert.equal(result.running, false);
  assert.ok(existsSync(join(home, 'work/observed')));
  assert.throws(() => process.kill(worker, 0), { code: 'ESRCH' });
});

test('停止只针对原监督进程，拒绝替换锁、损坏锁和无法确认的终态', async (t) => {
  const { cli, home, id } = await setup(t);
  const file = join(home, '.local/state/pstack', id + '.json');
  const lock = file + '.lock';
  const original = readFileSync(lock);
  try {
    writeFileSync(lock, String(process.pid));
    await assert.rejects(cli('stop'), /resume_identity_changed/);
    writeFileSync(lock, '{');
    await assert.rejects(cli('stop'), /JSON/);
    assert.ok(!existsSync(file + '.stop'));
  } finally {
    writeFileSync(lock, original);
  }
  assert.equal((await cli('stop')).status, 'stopped');
  const state = JSON.parse(readFileSync(file));
  for (const status of ['authority_changed', 'lease_lost', 'running', 'unknown']) {
    writeFileSync(file, JSON.stringify({ ...state, status }));
    await assert.rejects(cli('stop'), /stop_not_confirmed/);
    if (status === 'lease_lost') assert.equal((await cli('status')).status, status);
  }
  writeFileSync(file, JSON.stringify(state));
  writeFileSync(file + '.flock', String(process.pid));
  await assert.rejects(cli('stop'), /client_stop_unconfirmed/);
  assert.equal(readFileSync(file + '.flock', 'utf8'), String(process.pid));
});

test('停止请求发布时换锁，不改投新进程也不删除新锁', async (t) => {
  const { cli, home, id, env } = await setup(t);
  const file = join(home, '.local/state/pstack', id + '.json');
  const worker = JSON.parse(readFileSync(file + '.lock'));
  const hook = join(home, 'replace.cjs');
  writeFileSync(hook, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(file + '.stop')}) {
        fs.writeFileSync(${JSON.stringify(file + '.lock')}, '${process.pid}');
      }
      rename(from, to);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = '--require=' + hook;
  await assert.rejects(cli('stop'), /resume_identity_changed/);
  delete env.NODE_OPTIONS;
  await expectExit(worker, 15000);
  assert.equal(JSON.parse(readFileSync(file + '.stop')), worker);
  assert.equal(JSON.parse(readFileSync(file + '.lock')), process.pid);
});

test('退役后所有启动方式在读取认领回执和创建状态前拒绝执行', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pstack-retired-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  for (const action of ['start', 'worker', 'service']) {
    await assert.rejects(promisify(execFile)(process.execPath, [entry, action, randomUUID()], {
      env: { HOME: home, PATH: process.env.PATH, PSTACK_FULL_DELIVERY: '1' },
    }), /pstack_supervisor_retired/);
  }
  assert.equal(existsSync(join(home, '.local')), false);
});

test('安装升级只切换历史管理入口，保留在途进程、旧版文件和补录所需字段', async (t) => {
  const { cli, home, env, state, id, file } = await setup(t);
  const files = 'packages/brain/scripts/pstack-runtime';
  const repo = join(home, 'repo');
  const source = join(repo, files);
  const command = join(home, '.local/bin/pstack-runtime.mjs');
  const releases = join(home, '.local/share/pstack-runtime');
  const legacy = join(releases, '1'.repeat(40));
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  for (const directory of [source, legacy, join(home, '.local/bin')]) mkdirSync(directory, { recursive: true });
  const old = join(legacy, 'cli.mjs');
  writeFileSync(old, 'legacy');
  symlinkSync(old, command);
  for (const name of ['cli.mjs', 'install.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(source, name));
  }
  git('init', '-q', '-b', 'cp-fixture');
  git('remote', 'add', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  git('add', files);
  git('-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'fixture');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, [join(source, 'install.mjs')], { env });
  assert.deepEqual(readdirSync(join(releases, git('rev-parse', 'HEAD'))), ['cli.mjs']);
  assert.equal(readFileSync(old, 'utf8'), 'legacy');
  assert.deepEqual(await cli('status', command), {
    id, status: 'running', running: true, updatedAt: state.updatedAt, threadId: state.threadId, runtime: 'codex',
  });
  await assert.rejects(cli('start', command), /pstack_supervisor_retired/);
  assert.deepEqual(JSON.parse(readFileSync(file)), state);
  assert.equal((await cli('stop', command)).status, 'stopped');
  writeFileSync(file, JSON.stringify({ ...state, status: 'blocked' }));
  const result = JSON.parse(execFileSync(command, ['status', id], { env }));
  assert.equal(result.running, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.threadId, state.threadId);
});
