#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { fork, execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync,
  openSync,
  ftruncateSync,
  constants,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  existsSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { runClient, probeClient } from './adapter.mjs';
import { supervise } from './supervise.mjs';
import { installedOnMac, launchEnvironment, submit } from './launch.mjs';

let launchRequest;
const [action, id, key] = process.argv.slice(2);
const env = process.env;
const root = join(homedir(), '.local', 'state', 'pstack');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const atomic = (path, value) => {
  const temp = path + '.' + process.pid;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
};
function privatePath(path, directory = false) {
  const info = lstatSync(path);
  if (
    !isAbsolute(path) ||
    (directory ? !info.isDirectory() : !info.isFile()) ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== (directory ? 0o700 : 0o600)
  )
    throw Error('insecure_runtime_path');
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
}
function acquire(path, verifyOnly = false) {
  const flags = verifyOnly ? constants.O_RDONLY : constants.O_CREAT | constants.O_RDWR;
  const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600);
  privatePath(path);
  const result = spawnSync(
    'python3',
    [
      '-I',
      '-S',
      '-c',
      [
        'import fcntl, sys',
        'try: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)',
        'except BlockingIOError: sys.exit(75)',
      ].join('\n'),
    ],
    { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 },
  );
  if (result.status === 75) throw Error('already_supervised');
  if (result.status !== 0) throw Error('runtime_lock_unavailable');
  const pending = readFileSync(path, 'utf8');
  if (pending) {
    const pid = Number(pending);
    if (verifyOnly || !Number.isSafeInteger(pid) || pid <= 1 || alive(pid)) throw Error('client_stop_unconfirmed');
    ftruncateSync(fd, 0);
  }
  return fd;
}

async function request(url, options = {}) {
  try {
    const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if ([500, 502, 503, 504].includes(response.status)) throw Error('brain_unavailable');
    return response.ok ? await response.json() : null;
  } catch (error) {
    if (
      error.name === 'TimeoutError' ||
      ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(error.cause?.code)
    )
      throw Error('brain_unavailable');
    throw error;
  }
}

function workspace() {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) =>
    execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8', env: clean }).trim();
  const remote = git('remote', 'get-url', 'origin');
  const repo =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)perfectuser21\/([\w.-]+?)(?:\.git)?$/.exec(
      remote,
    )?.[1];
  const branch = git('branch', '--show-current');
  if (
    !repo ||
    !/^cp-/.test(branch) ||
    realpathSync(git('rev-parse', '--show-toplevel')) !== process.cwd() ||
    git('rev-parse', '--git-common-dir') === git('rev-parse', '--git-dir')
  )
    throw Error('isolated_checkout_required');
  return { repo, branch, cwd: process.cwd() };
}
async function main() {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id ?? '')) throw Error('invalid_task_id');
  process.umask(0o077);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  privatePath(root, true);
  const file = join(root, id + '.json'),
    lock = file + '.lock',
    stop = file + '.stop';
  function lockPid() {
    try {
      privatePath(lock);
      const pid = read(lock);
      if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('stale_lock_review_required');
      return pid;
    } catch (error) {
      if (error.code === 'ENOENT' && error.path === lock) return null;
      throw error;
    }
  }
  if (action === 'status' || action === 'stop') {
    privatePath(file);
    const initial = read(file);
    const target = initial.lockPid;
    const snapshot = () => {
      let pid = lockPid();
      if (pid !== null && !alive(pid)) {
        if (lockPid() !== null) throw Error('stale_lock_review_required');
        pid = null;
      }
      const state = read(file);
      if (
        initial.id !== id ||
        !initial.owner ||
        !initial.epoch ||
        state.owner !== initial.owner ||
        state.epoch !== initial.epoch ||
        state.id !== id ||
        state.lockPid !== target ||
        (pid !== null && pid !== target)
      )
        throw Error('resume_identity_changed');
      return { pid, state };
    };
    let { pid, state } = snapshot();
    if (action === 'stop') {
      if (!Number.isSafeInteger(target) || target <= 1) throw Error('stop_not_confirmed');
      if (pid !== null && ['starting', 'running', 'waiting'].includes(state.status)) atomic(stop, target);
      else if (!['stopped', 'completed'].includes(state.status)) throw Error('stop_not_confirmed');
      for (let n = 0; n < 150 && (pid !== null || alive(target)); n++) {
        await sleep(100);
        ({ pid, state } = snapshot());
      }
      if (pid !== null || alive(target)) throw Error('stop_not_confirmed');
      // 独占确认 guard 和客户端已释放描述符，保留异常残留记录。
      acquire(file + '.flock', true);
      ({ pid, state } = snapshot());
      if (pid !== null || !['stopped', 'completed'].includes(state.status)) throw Error('stop_not_confirmed');
    }
    if (pid === null && (alive(target) || ['starting', 'running', 'waiting'].includes(state.status)))
      throw Error('stop_not_confirmed');
    const { status, updatedAt, runtime, threadId, restarts, error } = state;
    console.log(JSON.stringify({ id, running: pid !== null, status, updatedAt, runtime, threadId, restarts, error }));
    return;
  }
  const entry = fileURLToPath(import.meta.url);
  if (action === 'service') {
    if (!installedOnMac(entry) || !/^[a-f0-9-]{36}$/.test(key ?? '')) throw Error('invalid_launch');
    const requestFile = join(root, key);
    privatePath(requestFile);
    const request = read(requestFile);
    if (request.id !== id) throw Error('invalid_launch');
    launchRequest = requestFile;
    Object.assign(env, launchEnvironment(request.env));
    process.chdir(request.cwd);
  }
  if (env.PSTACK_FULL_DELIVERY !== '1') throw Error('full_delivery_grant_required');
  if (env.PSTACK_SUPERVISED === '1' || env.CODEX_MANAGED_ARGS_FILE || env.CECELIA_HEADLESS === 'true')
    throw Error('recursive_or_managed_run');
  if (action === 'start') {
    if (installedOnMac(entry)) {
      const reply = await submit(entry, id, root, read);
      if (reply.status !== 'running') throw Error(reply.status);
      console.log(JSON.stringify(reply));
      return;
    }
    const child = fork(entry, ['worker', id], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const reply = await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', () => reject(Error('worker_start_failed')));
    });
    if (child.connected) child.disconnect();
    child.unref();
    if (reply.status !== 'running') throw Error(reply.status);
    console.log(JSON.stringify(reply));
    return;
  }
  if (!launchRequest && (action !== 'worker' || !process.send)) throw Error('expected_start_status_stop');
  const runtime = env.PSTACK_RUNTIME || 'codex';
  const path = env.WATCHDOG_CLAIM_RECEIPT;
  if (!path) throw Error('private_claim_receipt_required');
  privatePath(path);
  const receipt = read(path);
  if (
    receipt.id !== id ||
    receipt.executor_kind !== 'headed-session' ||
    !receipt.claim_epoch ||
    !Number.isInteger(receipt.lease_seconds) ||
    receipt.lease_seconds < 120 ||
    receipt.lease_seconds > 14400
  )
    throw Error('valid_lease_required');
  const base = env.BRAIN_API_URL || 'http://localhost:5221';
  if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base)) throw Error('local_brain_required');
  const url = base + '/api/brain/tasks/' + id;
  const identity = workspace();
  const lockFd = acquire(file + '.flock');
  const previousPid = lockPid();
  if (alive(previousPid)) throw Error('already_supervised');
  const stale = previousPid !== null;
  if (stale && !existsSync(file)) throw Error('stale_lock_review_required');
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  let acknowledged = false,
    published = false;
  const state = {
    id,
    lockPid: process.pid,
    ...identity,
    runtime,
    url,
    epoch: receipt.claim_epoch,
    owner: randomUUID(),
  };
  function save(value) {
    atomic(file, value);
    if (!acknowledged) {
      acknowledged = true;
      const reply = { id, status: value.status, runtime };
      if (launchRequest) atomic(launchRequest + '.reply', reply);
      else process.send(reply);
    }
  }
  let timer;
  try {
    timer = setInterval(() => {
      if (existsSync(stop) && read(stop) === process.pid) abort();
    }, 300);
    if (existsSync(file)) {
      privatePath(file);
      const previous = read(file);
      if (stale) {
        const pid = lockPid();
        if (
          pid !== previousPid ||
          previous.lockPid !== pid ||
          !['running', 'waiting', 'starting'].includes(previous.status) ||
          (existsSync(stop) && read(stop) === pid)
        )
          throw Error('stale_lock_review_required');
        if (previous.epoch !== state.epoch) throw Error('resume_identity_changed');
      }
      if (previous.epoch === state.epoch) {
        if (
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(previous.owner ?? '') ||
          previous.id !== id ||
          previous.repo !== identity.repo ||
          previous.branch !== identity.branch ||
          previous.cwd !== state.cwd ||
          previous.runtime !== runtime ||
          previous.url !== url
        )
          throw Error('resume_identity_changed');
        Object.assign(state, {
          restarts: previous.restarts,
          deliveryRetry: previous.deliveryRetry,
          retryTurn: previous.retryTurn,
          selection: previous.selection,
          threadId: previous.threadId,
          owner: previous.owner,
          until: previous.until,
        });
      }
    }
    if (!(Date.parse(state.until ?? receipt.lease_until) > Date.now())) throw Error('lease_expired');
    await probeClient(runtime);
    if (stale) atomic(lock, process.pid);
    else writeFileSync(lock, JSON.stringify(process.pid), { flag: 'wx' });
    published = true;
    atomic(file, { ...state, status: 'starting' });
    env.PSTACK_SUPERVISED = '1';
    env.TASK_ID = id;
    env.BRAIN_API_URL = base;
    const get = async () => {
      const task = await request(url);
      if (!task) throw Error('task_read_failed');
      return task;
    };
    const renew = async () => {
      const current = workspace();
      if (current.repo !== identity.repo || current.branch !== identity.branch) return false;
      const { claimed_by, claim_epoch, lease_seconds } = receipt;
      const body = await request(url + '/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claimer: claimed_by, claim_epoch, pstack_owner: state.owner }),
      });
      if (!body) return false;
      const now = Date.now();
      const remaining = Date.parse(body.lease_until) - now;
      if (
        body.ok !== true ||
        body.pstack_owner !== state.owner ||
        body.lease_seconds !== lease_seconds ||
        !Number.isSafeInteger(body.heartbeat_count) ||
        body.heartbeat_count < 1 ||
        !(remaining > 0 && remaining <= lease_seconds * 1000 + 1000)
      )
        return false;
      atomic(path + '.heartbeat', {
        id,
        claimed_by,
        claim_epoch,
        lease_seconds,
        confirmed_at: new Date(now).toISOString(),
        lease_until: body.lease_until,
      });
      return body.lease_until;
    };
    await supervise({
      state,
      receipt,
      signal: controller.signal,
      save,
      read: get,
      renew,
      run: (args) => runClient({ ...args, lockFd }),
    });
  } catch (error) {
    if (acknowledged) save({ ...state, status: 'unavailable', error: error.code || 'runtime_error' });
    throw error;
  } finally {
    clearInterval(timer);
    if (published && lockPid() === process.pid) unlinkSync(lock);
  }
}
main().catch((error) => {
  const status = error.code || error.message;
  if (launchRequest && existsSync(launchRequest)) atomic(launchRequest + '.reply', { id, status });
  else if (process.connected) process.send({ id, status });
  else console.error(status);
  process.exitCode = 1;
});
