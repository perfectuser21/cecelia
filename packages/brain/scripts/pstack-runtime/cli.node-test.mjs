import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, cpSync, readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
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

import { reconnectTests } from './reconnect.node-test.mjs';

reconnectTests(setup);

async function setup(t, installed = false, service) {
  const home = mkdtempSync(join(tmpdir(), 'pstack-cli-'));
  const cwd = join(home, 'work');
  const git = (...args) =>
    execFileSync('git', ['-C', home, ...args], { stdio: 'pipe', env: { HOME: home, PATH: process.env.PATH } });
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  git('-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'base');
  git('worktree', 'add', '-b', 'cp-runtime', cwd);
  const id = randomUUID(),
    now = new Date().toISOString();
  const task = {
    id,
    claimed_at: now,
    claimed_by: 'owner',
    status: 'in_progress',
    task_type: 'dev',
    executor_kind: 'headed-session',
    payload: { headed_manual: 'true', repo: 'cecelia', branch: 'cp-runtime', work_kind: 'coding_mutation' },
    result: {
      coding_pathway_selection: {
        actor: 'owner',
        playbook: 'feature',
        source_revision: 'a'.repeat(40),
        acceptance: ['done'],
      },
    },
  };
  const lease_until = new Date(Date.now() + 3600000).toISOString();
  const receipt = join(home, 'claim');
  const claim_epoch = '2026-12-21 01:02:03.000123+00';
  writeFileSync(
    receipt,
    JSON.stringify({
      id,
      executor_kind: 'headed-session',
      claimed_at: now,
      claimed_by: 'owner',
      claim_epoch,
      lease_seconds: 3600,
      lease_until,
    }),
    { mode: 0o600 },
  );
  const bin = join(home, 'cursor');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
if(process.argv.includes('--version')) console.log('2026.12');
else if(process.argv.includes('--help')) console.log('Cursor Agent --resume --print --output-format create-chat');
else if(process.argv.includes('status')) console.log(JSON.stringify({status:'authenticated',isAuthenticated:true,userInfo:{userId:'fixture'}}));
else if(process.argv.includes('create-chat')) console.log('session1');
else {require('fs').writeFileSync('alive',String(process.pid));setInterval(()=>{},1000);}
`,
    { mode: 0o700 },
  );
  let unavailable = true;
  const owners = new Set();
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (service?.(req, res, data, task)) return;
    if (unavailable) {
      unavailable = false;
      return res.writeHead(503).end();
    }
    if (req.url === '/api/brain/tasks/' + id) return res.end(JSON.stringify(task));
    if (req.url.endsWith('/heartbeat')) owners.add(JSON.parse(data).pstack_owner);
    if (req.url.endsWith('/heartbeat') && JSON.parse(data).claim_epoch === claim_epoch)
      return res.end(
        JSON.stringify({
          ok: true,
          lease_until,
          lease_seconds: 3600,
          heartbeat_count: 1,
          pstack_owner: JSON.parse(data).pstack_owner,
        }),
      );
    res.writeHead(409).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    PSTACK_FULL_DELIVERY: '1',
    HOME: home,
    PATH: process.env.PATH,
    PSTACK_RUNTIME: 'cursor',
    PSTACK_CURSOR_BIN: bin,
    WATCHDOG_CLAIM_RECEIPT: receipt,
    BRAIN_API_URL: 'http://127.0.0.1:' + server.address().port,
  };
  let entry = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  if (installed) {
    const release = join(home, '.local/share/pstack-runtime', '1'.repeat(40));
    cpSync(fileURLToPath(new URL('.', import.meta.url)), release, { recursive: true });
    entry = join(release, 'cli.mjs');
    delete env.PSTACK_RUNTIME;
    env.PSTACK_CODEX_BIN = join(home, 'codex');
    writeFileSync(
      env.PSTACK_CODEX_BIN,
      `#!/usr/bin/env node
if(process.argv.includes('--version')) console.log('codex-cli 1.0');
else require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(!id)return;
  if(method==='thread/goal/set') require('fs').writeFileSync('alive',String(process.pid));
  const result={thread:{id:'test-thread',cwd:process.cwd(),ephemeral:false},goal:params};
  console.log(JSON.stringify({id,result}));
});
`,
      { mode: 0o700 },
    );
  }
  const cli = async (action) =>
    JSON.parse((await promisify(execFile)(process.execPath, [entry, action, id], { cwd, env, timeout: 25000 })).stdout);
  t.after(async () => {
    await cli('stop').catch(() => {});
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { cli, cwd, home, id, owners, receipt, env, git, task };
}

test(
  'macOS 安装版 Codex 由用户 launchd 一次性托管，停止后移除任务',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { cli, cwd, home, id } = await setup(t, true);
    assert.equal((await cli('start')).runtime, 'codex');
    const lock = join(home, '.local/state/pstack', id + '.json.lock');
    const worker = JSON.parse(readFileSync(lock, 'utf8'));
    const parent = execFileSync('ps', ['-o', 'ppid=', '-p', String(worker)], { encoding: 'utf8' }).trim();
    const services = () => execFileSync('/bin/launchctl', ['list'], { encoding: 'utf8' });
    assert.ok(
      services()
        .split('\n')
        .some((line) => line.split('\t')[0] === parent && line.includes(id)),
      'missing launchd owner',
    );
    for (let i = 0; i < 100 && !existsSync(join(cwd, 'alive')); i++) await sleep(50);
    assert.ok(existsSync(join(cwd, 'alive')));
    await assert.rejects(cli('start'), /already_supervised/);
    assert.equal((await cli('stop')).status, 'stopped');
    for (let i = 0; i < 50 && services().includes(id); i++) await sleep(100);
    assert.ok(!services().includes(id));
  },
);

test('终端退出后继续运行，重复启动被拒，停止后无存活进程', async (t) => {
  const { cli, cwd, home, id, owners, receipt } = await setup(t);
  assert.equal((await cli('start')).status, 'running');
  for (let i = 0; i < 100 && !existsSync(join(cwd, 'alive')); i++) await sleep(50);
  assert.ok(existsSync(join(cwd, 'alive')));
  assert.equal((await cli('status')).threadId, 'session1');
  assert.ok(existsSync(receipt + '.heartbeat'));
  await assert.rejects(cli('start'), /already_supervised/);
  const stopped = await cli('stop');
  assert.equal(stopped.running, false);
  assert.equal(stopped.status, 'stopped');
  rmSync(join(cwd, 'alive'));
  assert.equal((await cli('start')).status, 'running');
  for (let i = 0; i < 100 && !existsSync(join(cwd, 'alive')); i++) await sleep(50);
  const client = Number(readFileSync(join(cwd, 'alive'), 'utf8'));
  const lock = join(home, '.local', 'state', 'pstack', id + '.json.lock');
  const worker = JSON.parse(readFileSync(lock, 'utf8'));
  assert.ok(worker > 1 && client > 1);
  const guard = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(client)], { encoding: 'utf8' }).trim());
  assert.ok(guard > 1);
  process.kill(guard, 'SIGSTOP');
  try {
    process.kill(worker, 'SIGKILL');
    await sleep(100);
    await assert.rejects(cli('start'), /already_supervised/);
  } finally {
    process.kill(guard, 'SIGCONT');
  }
  await expectExit(client, 3000);
  await assert.rejects(cli('stop'), /stale_lock_review_required/);
  const statePath = lock.slice(0, -5);
  const snapshot = readFileSync(statePath, 'utf8');
  const legacy = JSON.parse(snapshot);
  delete legacy.lockPid;
  writeFileSync(statePath, JSON.stringify(legacy));
  await assert.rejects(cli('start'), /stale_lock_review_required/);
  writeFileSync(statePath, snapshot);
  writeFileSync(statePath + '.stop', JSON.stringify(worker));
  await assert.rejects(cli('start'), /stale_lock_review_required/);
  rmSync(statePath + '.stop');
  const original = readFileSync(receipt, 'utf8');
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(original), claim_epoch: 'different' }));
  await assert.rejects(cli('start'), /resume_identity_changed/);
  writeFileSync(receipt, original);
  rmSync(join(cwd, 'alive'));
  const attempts = await Promise.allSettled([cli('start'), cli('start')]);
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  for (let i = 0; i < 100 && !existsSync(join(cwd, 'alive')); i++) await sleep(50);
  assert.ok(existsSync(join(cwd, 'alive')));
  assert.equal((await cli('status')).threadId, 'session1');
  assert.equal(owners.size, 1);
  const orphan = Number(readFileSync(join(cwd, 'alive'), 'utf8'));
  const parent = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(orphan)], { encoding: 'utf8' }).trim());
  assert.ok(parent > 1);
  try {
    process.kill(parent, 'SIGSTOP');
    process.kill(JSON.parse(readFileSync(lock, 'utf8')), 'SIGKILL');
    process.kill(parent, 'SIGKILL');
    await sleep(200);
    process.kill(orphan, 0);
    await assert.rejects(cli('start'), /already_supervised|client_stop_unconfirmed/);
  } finally {
    process.kill(orphan, 'SIGKILL');
  }
});

test('停止轮询读锁之前监督进程已清锁，仍确认原进程退出', async (t) => {
  const { cli, home, id, env } = await setup(t);
  await cli('start');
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
  await cli('start');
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
  await cli('start');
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

async function conflict(t) {
  const fixture = await setup(t, true);
  const { git, cwd, home, cli, receipt } = fixture;
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.com');
  const work = (...args) => git('-C', cwd, ...args).toString().trim();
  for (const dir of [home, cwd]) {
    writeFileSync(join(dir, 'file'), dir);
    git('-C', dir, 'add', 'file');
    git('-C', dir, 'commit', '-qm', 'edit');
  }
  const target = git('rev-parse', 'HEAD').toString().trim();
  await cli('start');
  const client = () => readFileSync(join(cwd, 'alive'), 'utf8');
  for (let i = 0; i < 100 && !existsSync(join(cwd, 'alive')); i++) await sleep(50);
  const pid = client();
  const heartbeat = () => JSON.parse(readFileSync(receipt + '.heartbeat')).confirmed_at;
  const pulse = async () => {
    const previous = heartbeat();
    for (let i = 0; i < 300 && heartbeat() === previous; i++) await sleep(50);
    const status = await cli('status');
    assert.equal(status.status, 'running');
    assert.notEqual(heartbeat(), previous);
    assert.equal(status.threadId, 'test-thread');
    assert.equal(client(), pid);
  };
  assert.throws(() => work('rebase', target), /CONFLICT|could not apply/);
  assert.equal(work('branch', '--show-current'), '');
  assert.equal(work('rev-parse', 'REBASE_HEAD'), work('rev-parse', 'cp-runtime'));
  return { ...fixture, work, pulse };
}

test('隔离安装的 Codex 在原树变基冲突及恢复后持续续租', async (t) => {
  const { cli, work, pulse, owners } = await conflict(t);
  await pulse();
  writeFileSync(join(work('rev-parse', '--show-toplevel'), 'file'), 'resolved');
  work('add', 'file');
  work('-c', 'core.editor=true', 'rebase', '--continue');
  assert.equal(work('branch', '--show-current'), 'cp-runtime');
  await pulse();
  assert.equal(owners.size, 1);
  assert.equal((await cli('stop')).status, 'stopped');
});

test('原树冲突解决后先提交再继续变基仍能续租', async (t) => {
  const { cli, work, pulse, cwd } = await conflict(t);
  writeFileSync(join(cwd, 'file'), 'resolved');
  work('add', 'file');
  work('commit', '-qm', 'resolve');
  await pulse();
  work('rebase', '--continue');
  assert.equal(work('branch', '--show-current'), 'cp-runtime');
  assert.equal((await cli('stop')).status, 'stopped');
});

test('变基中拒绝工作树漂移、伪造现场和失权，并响应停止', { concurrency: 4 }, async (t) => {
  const cases = [
    ['普通分离', ({ work }) => {
      work('rebase', '--quit');
    }],
    ['伪造变基', ({ work }) => {
      const target = work('rev-parse', 'HEAD');
      work('checkout', '-f', '--detach', 'cp-runtime');
      work('checkout', '--detach', target);
    }],
    ['他人可写的变基记录', ({ work }) => {
      chmodSync(work('rev-parse', '--git-path', 'rebase-merge/head-name'), 0o666);
    }],
    ['伪造停止提交', ({ work }) => {
      const base = work('merge-base', 'HEAD', 'cp-runtime');
      for (const name of ['REBASE_HEAD', 'rebase-merge/stopped-sha'])
        writeFileSync(work('rev-parse', '--git-path', name), base + '\n');
    }],
    ['原分支漂移', ({ work }) => work('update-ref', 'refs/heads/cp-runtime', 'HEAD')],
    ['元数据冒名', ({ work }) => writeFileSync(work('rev-parse', '--git-path', 'rebase-merge/head-name'), 'refs/heads/cp-other\n')],
    ['仓库漂移', ({ work }) => work('remote', 'set-url', 'origin', 'https://github.com/perfectuser21/other')],
    ['改派', ({ task }) => (task.claimed_by = 'other'), 'authority_changed'],
    ['停止', async ({ cli }) => assert.equal((await cli('stop')).status, 'stopped'), 'stopped'],
  ];
  await Promise.all(cases.map(([name, change, expected = 'workspace_invalid']) =>
    t.test(name, async (child) => {
      const fixture = await conflict(child);
      const { cli, receipt, home, id } = fixture;
      const before = readFileSync(receipt + '.heartbeat', 'utf8');
      const lock = join(home, '.local/state/pstack', id + '.json.lock');
      const worker = JSON.parse(readFileSync(lock, 'utf8'));
      await change(fixture);
      await expectExit(worker, 20000);
      assert.ok(!existsSync(lock));
      assert.equal((await cli('status')).status, expected);
      assert.equal(readFileSync(receipt + '.heartbeat', 'utf8'), before);
    }),
  ));
});
