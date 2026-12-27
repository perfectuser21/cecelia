#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { lstatSync, openSync, constants, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [action, id] = process.argv.slice(2);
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
function verifyClientExit(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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
  if (readFileSync(fd, 'utf8')) throw Error('client_stop_unconfirmed');
}

async function main() {
  if (action !== 'status' && action !== 'stop') throw Error('pstack_supervisor_retired');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id ?? '')) throw Error('invalid_task_id');
  process.umask(0o077);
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
    verifyClientExit(file + '.flock');
    ({ pid, state } = snapshot());
    if (pid !== null || !['stopped', 'completed'].includes(state.status)) throw Error('stop_not_confirmed');
  }
  if (pid === null && (alive(target) || ['starting', 'running', 'waiting'].includes(state.status)))
    throw Error('stop_not_confirmed');
  const { status, updatedAt, runtime, threadId, restarts, deploymentRecoveries, error } = state;
  console.log(
    JSON.stringify({
      id,
      running: pid !== null,
      status,
      updatedAt,
      runtime,
      threadId,
      restarts,
      deploymentRecoveries,
      error,
    }),
  );
}
main().catch((error) => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
