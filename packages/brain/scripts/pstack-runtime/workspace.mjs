import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
const git = (...args) =>
  execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8', env, stdio: 'pipe' }).trimEnd();

function requireValid(condition) {
  if (!condition) throw Error('isolated_checkout_required');
}

function trustedStat(path) {
  const info = lstatSync(path, { bigint: true });
  requireValid(info.uid === BigInt(process.getuid()) && !(info.mode & 0o022n));
  return info;
}

function directory(path) {
  const info = trustedStat(path);
  requireValid(info.isDirectory() && realpathSync(path) === path);
  return [path, info.dev, info.ino].join(':');
}

function field(dir, name) {
  const path = join(dir, name);
  const info = trustedStat(path);
  requireValid(info.isFile() && info.nlink === 1n && info.size <= 4096n);
  const value = readFileSync(path, 'utf8');
  requireValid(/^[^\r\n\0]+\n?$/.test(value));
  return value.replace(/\n$/, '');
}

function checkout() {
  const [cwd, dir, common] = git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir')
    .split('\n');
  requireValid(cwd === process.cwd() && dir !== common && realpathSync(field(dir, 'gitdir')) === join(cwd, '.git'));
  const remote = git('remote', 'get-url', 'origin');
  const repo =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)perfectuser21\/([\w.-]+?)(?:\.git)?$/.exec(
      remote,
    )?.[1];
  requireValid(repo);
  const key = JSON.stringify([directory(cwd), directory(dir), directory(common), remote]);
  return { key, cwd, dir, repo, branch: git('branch', '--show-current') };
}

function rebaseDir(dir) {
  const dirs = ['rebase-merge', 'rebase-apply'].filter((name) => lstatSync(join(dir, name), { throwIfNoEntry: false }));
  requireValid(dirs.length <= 1);
  return dirs[0];
}

function reflog(dir) {
  const path = join(dir, 'logs/HEAD');
  const info = trustedStat(path);
  requireValid(info.isFile() && info.nlink === 1n && realpathSync(path) === path);
  return { inode: info.ino, text: readFileSync(path, 'utf8') };
}

function checkTransition(anchor, log, orig, onto, head) {
  requireValid(anchor.inode === log.inode && log.text.startsWith(anchor.text) && log.text.endsWith('\n'));
  let tip = anchor.tip;
  let started = false;
  for (const row of log.text.slice(anchor.text.length, -1).split('\n')) {
    const [before, after] = row.split(' ', 2);
    const action = row.split('\t')[1] ?? '';
    requireValid(before === tip);
    if (started && action.startsWith('commit: ')) {
      requireValid(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(after));
      requireValid(git('rev-parse', after + '^@') === before);
    } else if (started) requireValid(/^rebase \((pick|continue|reword|squash|fixup)\): /.test(action));
    else if (action.startsWith('rebase (start): checkout ')) {
      requireValid(before === orig && after === onto);
      started = true;
    } else requireValid(/^commit( \(amend\))?: /.test(action));
    tip = after;
  }
  requireValid(started && tip === head);
}

function checkRebase(dir, mode, branch, anchor) {
  const path = join(dir, mode);
  const key = directory(path);
  const ref = 'refs/heads/' + branch;
  requireValid(field(path, 'head-name') === ref);
  const orig = field(path, 'orig-head');
  const onto = field(path, 'onto');
  const head = field(dir, 'HEAD');
  const stopped = field(dir, 'REBASE_HEAD');
  for (const oid of [orig, onto, head, stopped]) requireValid(/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(oid));
  requireValid(orig === field(dir, 'ORIG_HEAD') && orig === git('rev-parse', '--verify', ref));
  requireValid(stopped === field(path, mode === 'rebase-merge' ? 'stopped-sha' : 'original-commit'));
  git('merge-base', '--is-ancestor', stopped, orig);
  requireValid(git('rev-list', '--max-count=1', stopped, '--not', head) === stopped);
  git('merge-base', '--is-ancestor', onto, head);
  checkTransition(anchor, reflog(dir), orig, onto, head);
  return key;
}

export function workspace() {
  const { key, cwd, dir, repo, branch } = checkout();
  requireValid(/^cp-/.test(branch) && !rebaseDir(dir));
  let anchor;
  let pending;
  function verify(allowRebase) {
    const current = checkout();
    requireValid(current.key === key);
    const mode = rebaseDir(dir);
    if (current.branch === branch && !mode) {
      anchor = { ...reflog(dir), tip: git('rev-parse', '--verify', 'refs/heads/' + branch) };
      pending = undefined;
      return;
    }
    requireValid(allowRebase && !current.branch && mode && anchor);
    const active = checkRebase(dir, mode, branch, anchor);
    requireValid(!pending || pending === active);
    pending = active;
  }
  function valid(allowRebase) {
    try {
      verify(allowRebase);
      return true;
    } catch {
      return false;
    }
  }
  return { identity: { repo, branch, cwd }, valid };
}
