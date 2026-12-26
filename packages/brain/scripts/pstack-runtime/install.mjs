import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const git = (...args) =>
  execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    encoding: 'utf8',
  }).trimEnd();
const revision = git('rev-parse', 'HEAD');
const remote = git('remote', 'get-url', 'origin');
if (!/^(https:\/\/github\.com\/|git@github\.com:)perfectuser21\/cecelia(\.git)?$/.test(remote)) {
  throw Error('expected_cecelia');
}
git('merge-base', '--is-ancestor', revision, 'origin/main');
const base = join(homedir(), '.local');
const releases = join(base, 'share', 'pstack-runtime');
const directory = join(releases, revision);
const command = join(base, 'bin', 'pstack-runtime.mjs');
mkdirSync(directory, { recursive: true, mode: 0o700 });
mkdirSync(join(base, 'bin'), { recursive: true, mode: 0o700 });
for (const name of ['cli.mjs', 'workspace.mjs', 'adapter.mjs', 'guard.mjs', 'launch.mjs', 'supervise.mjs']) {
  const body = git('show', revision + ':packages/brain/scripts/pstack-runtime/' + name) + '\n';
  const output = join(directory, name);
  try {
    writeFileSync(output, body, { flag: 'wx', mode: 0o500 });
  } catch (error) {
    if (error.code !== 'EEXIST' || readFileSync(output, 'utf8') !== body) throw error;
  }
}
const entry = join(directory, 'cli.mjs');
try {
  if (!readlinkSync(command).startsWith(releases + '/')) throw Error('unmanaged_install');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const temp = command + '.' + process.pid;
symlinkSync(entry, temp);
renameSync(temp, command);
console.log(command, revision);
