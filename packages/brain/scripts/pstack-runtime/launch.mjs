import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export function installedOnMac(entry) {
  const release = dirname(entry);
  return (
    process.platform === 'darwin' &&
    /^[a-f0-9]{40}$/.test(basename(release)) &&
    dirname(release) === join(realpathSync(homedir()), '.local/share/pstack-runtime')
  );
}

export function launchEnvironment(source) {
  const allowed = [
    'PATH',
    'LANG',
    'TERM',
    'TMPDIR',
    'USER',
    'SHELL',
    'CODEX_HOME',
    'BRAIN_API_URL',
    'WATCHDOG_CLAIM_RECEIPT',
    'PSTACK_RUNTIME',
    'PSTACK_FULL_DELIVERY',
    'PSTACK_CODEX_BIN',
    'PSTACK_CURSOR_BIN',
  ];
  return Object.fromEntries(allowed.filter((name) => source[name]).map((name) => [name, source[name]]));
}

export async function submit(entry, id, root, read) {
  const key = randomUUID();
  const label = 'local.pstack.' + id + '.' + key;
  const path = join(root, key);
  const env = launchEnvironment(process.env);
  writeFileSync(path, JSON.stringify({ id, cwd: process.cwd(), env }), { mode: 0o600, flag: 'wx' });
  const launch = (...args) => execFileSync('/bin/launchctl', args, { stdio: 'ignore', timeout: 5000 });
  let received = false;
  try {
    // A one-shot parent remains registered for the worker lifetime, including supervisor crashes.
    launch(
      'submit',
      '-l',
      label,
      '--',
      '/usr/bin/env',
      '-i',
      'HOME=' + homedir(),
      'PATH=/usr/bin:/bin',
      '/bin/sh',
      '-c',
      '"$1" "$2" service "$3" "$4"; exec /bin/launchctl remove "$0"',
      label,
      process.execPath,
      entry,
      id,
      key,
    );
    const end = Date.now() + 90000;
    while (Date.now() < end) {
      if (existsSync(path + '.reply')) {
        const reply = read(path + '.reply');
        received = true;
        return reply;
      }
      await sleep(100);
    }
    throw Error('launchd_start_timeout');
  } finally {
    if (!received) {
      spawnSync('/bin/launchctl', ['remove', label], { stdio: 'ignore', timeout: 5000 });
    }
    for (const item of [path, path + '.reply']) if (existsSync(item)) unlinkSync(item);
  }
}
