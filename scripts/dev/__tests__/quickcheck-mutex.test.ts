import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, execSync, spawn, spawnSync } from 'child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';

const LOCK_LIB = resolve(__dirname, '../../lib/quickcheck-lock.sh');
const HAS_FLOCK = spawnSync('bash', ['-c', 'command -v flock']).status === 0;

function writeWorkload(dir: string, impl: 'flock' | 'mkdir'): string {
  const script = join(dir, 'qc.sh');
  writeFileSync(script, [
    '#!/usr/bin/env bash',
    `export QUICKCHECK_LOCK_IMPL=${impl}`,
    `source "${LOCK_LIB}"`,
    `acquire_quickcheck_lock "${dir}/qc.lock" "${dir}/qc.lockdir" || exit 1`,
    'echo "[test] working" >&2',
    'sleep "${HOLD_SEC:-2}"',
    `touch "${dir}/ran.$$"`,
    '',
  ].join('\n'));
  execSync(`chmod +x "${script}"`);
  return script;
}

function runAsync(script: string, env: NodeJS.ProcessEnv = {}, cwd?: string) {
  const child = spawn('bash', [script], { cwd, env: { ...process.env, ...env }, stdio: 'pipe' });
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
  const done = new Promise<{ code: number | null; out: string }>(resolve =>
    child.on('close', code => resolve({ code, out })));
  return { child, done };
}

const markers = (dir: string) => readdirSync(dir).filter(f => f.startsWith('ran.'));

describe.each([
  ['mkdir', true],
  ['flock', HAS_FLOCK],
] as const)('quickcheck 互斥锁（%s 实现）', (impl, available) => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qcmutex-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.skipIf(!available)('两个工作树能同时执行归档检查，同树竞争仍拒绝推送', async () => {
    const main = join(dir, 'main'), peer = join(dir, 'peer');
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      QUICKCHECK_LOCK_IMPL: impl, QUICKCHECK_LOCK_WAIT_SEC: '5' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) env[key] = undefined;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: main, env });
    mkdirSync(main);
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    for (const path of ['quickcheck.sh', 'lib/quickcheck-lock.sh', 'lib/worktree-node-modules.sh']) {
      const dest = join(main, 'scripts', path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(resolve(__dirname, '../..', path), dest);
    }
    git('add', '.'); git('commit', '-qm', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const test = join(main, 'scripts/ci/__tests__/basic-brain-archive-host.test.mjs');
    mkdirSync(dirname(test), { recursive: true });
    writeFileSync(test, `
      import {writeFileSync, existsSync} from 'node:fs';
      writeFileSync('ready', '');
      const end = Date.now() + 8000;
      while (!existsSync('../main/ready') || !existsSync('../peer/ready')) {
        if (Date.now() > end) throw new Error('工作树未并发');
        await new Promise(resolve => setTimeout(resolve, 25));
      }`);
    git('add', '.'); git('commit', '-qm', 'archive');
    git('worktree', 'add', '--detach', '-q', peer, 'HEAD');
    const script = 'scripts/quickcheck.sh';
    const first = runAsync(script, env, main);
    await expect.poll(() => existsSync(join(main, 'ready')), { timeout: 4000 }).toBe(true);
    const clash = spawnSync('bash', [script], { cwd: main, env: { ...env, QUICKCHECK_LOCK_WAIT_SEC: '0' } });
    const second = runAsync(script, env, peer);
    for (const result of await Promise.all([first.done, second.done])) expect(result.code, result.out).toBe(0);
    expect(clash.status).toBe(1);
    expect(clash.stderr.toString()).toContain('未拿到锁');
  }, 20000);

  it.skipIf(!available)('并发第二个等待第一个结束后照常执行，两个都跑完', async () => {
    const script = writeWorkload(dir, impl);
    const first = runAsync(script, { HOLD_SEC: '2' });
    await new Promise(r => setTimeout(r, 300));
    const second = runAsync(script, { HOLD_SEC: '0' });
    const [r1, r2] = await Promise.all([first.done, second.done]);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);
    expect(markers(dir).length).toBe(2);
  }, 20000);

  it.skipIf(!available)('等待超时则失败（exit 1），不放行', async () => {
    const script = writeWorkload(dir, impl);
    const first = runAsync(script, { HOLD_SEC: '4' });
    await new Promise(r => setTimeout(r, 300));
    const second = spawnSync('bash', [script], {
      env: { ...process.env, HOLD_SEC: '0', QUICKCHECK_LOCK_WAIT_SEC: '1' }, encoding: 'utf8',
    });
    expect(second.status).toBe(1);
    await first.done;
    expect(markers(dir).length).toBe(1);
  }, 20000);

  it.skipIf(!available)('锁在脚本结束后释放，下一次立即能跑', () => {
    const script = writeWorkload(dir, impl);
    expect(spawnSync('bash', [script], { env: { ...process.env, HOLD_SEC: '0' } }).status).toBe(0);
    expect(existsSync(join(dir, 'qc.lockdir'))).toBe(false);
    const again = spawnSync('bash', [script], {
      env: { ...process.env, HOLD_SEC: '0', QUICKCHECK_LOCK_WAIT_SEC: '1' }, encoding: 'utf8',
    });
    expect(again.status).toBe(0);
    expect(markers(dir).length).toBe(2);
  }, 15000);
});

describe('quickcheck 互斥锁（mkdir 陈旧锁回收）', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qcmutex-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('持锁进程已不存在（被强杀）时回收锁并立即执行', () => {
    const script = writeWorkload(dir, 'mkdir');
    const dead = spawnSync('bash', ['-c', 'echo $$']).stdout.toString().trim();
    mkdirSync(join(dir, 'qc.lockdir'));
    writeFileSync(join(dir, 'qc.lockdir', 'pid'), `${dead}\n`);
    const r = spawnSync('bash', [script], {
      env: { ...process.env, HOLD_SEC: '0', QUICKCHECK_LOCK_WAIT_SEC: '2' }, encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(markers(dir).length).toBe(1);
  }, 15000);
});
