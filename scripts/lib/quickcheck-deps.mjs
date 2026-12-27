import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

const [action, temporary, gitDir, commonDir, base] = process.argv.slice(2);
const scratch = realpathSync(temporary);
const snapshot = join(scratch, 'repo');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const linked = realpathSync(gitDir) !== realpathSync(commonDir);
const canCache = linked && stat(realpathSync(gitDir)).dev === stat(scratch).dev;
const cache = join(gitDir, 'quickcheck-deps');
const marker = '.quickcheck-deps-v1';
const lock = readFileSync('package-lock.json');
const key = createHash('sha256').update(lock).update(process.version + process.platform + process.arch).digest('hex');
const { packages } = JSON.parse(lock);
const workspaces = Object.keys(packages).filter(path => !path.split('/').includes('node_modules'));
if (!workspaces.includes('') || workspaces.some(path => path && !/^(apps|packages)\/[\w-]+$/.test(path))) {
  throw Error('锁文件的工作区路径无效');
}

function verify(root) {
  const installed = new Set();
  const hidden = join(root, 'node_modules/.package-lock.json');
  const metadata = stat(hidden) && JSON.parse(readFileSync(hidden)).packages;
  function checkPackage(item) {
    const path = relative(root, item);
    const expected = packages[path];
    if (!expected) throw Error(item);
    installed.add(path);
    if (expected.link) {
      if (!workspaces.includes(expected.resolved) || realpathSync(item) !== join(root, expected.resolved)) throw Error(item);
      return;
    }
    if (realpathSync(item) !== item) throw Error(item);
    const actual = JSON.parse(readFileSync(join(item, 'package.json')));
    const name = expected.name ?? path.split('node_modules/').pop();
    if (actual.version !== expected.version || actual.name !== name) throw Error(item);
    if (expected.integrity && metadata?.[path]?.integrity !== expected.integrity) throw Error(item);
    scan(item);
  }
  function scan(dir) {
    const modules = join(dir, 'node_modules');
    if (!stat(modules)) return;
    if (realpathSync(modules) !== modules) throw Error(modules);
    for (const name of readdirSync(modules)) {
      const path = join(modules, name);
      if (name.startsWith('.')) {
        if (stat(path).isSymbolicLink()) throw Error(path);
        if (name === '.bin') {
          for (const bin of readdirSync(path)) {
            if (!realpathSync(join(path, bin)).startsWith(modules + '/')) throw Error(join(path, bin));
          }
        }
      } else if (name.startsWith('@')) {
        if (stat(path).isSymbolicLink()) throw Error(path);
        for (const child of readdirSync(path)) checkPackage(join(path, child));
      } else checkPackage(path);
    }
  }
  for (const path of workspaces) scan(join(root, path));
  for (const [path, pkg] of Object.entries(packages)) {
    if (!pkg.optional && !workspaces.includes(path) && !installed.has(path)) throw Error(path);
  }
  if (packages['apps/dashboard']?.dependencies?.['react-router-dom']) {
    const dashboard = createRequire(join(root, 'apps/dashboard/package.json'));
    const router = createRequire(dashboard.resolve('react-router-dom/package.json'));
    if (!router.resolve('react-router/dom').startsWith(root + '/')) throw Error('react-router/dom');
  }
}

function reusable(root) {
  try {
    verify(root);
    return true;
  } catch (error) {
    console.error('[QuickCheck] 依赖需要隔离恢复', error.message);
    return false;
  }
}

function transfer(directory, restore) {
  for (const [index, path] of workspaces.entries()) {
    const workspace = join(snapshot, path);
    if (realpathSync(workspace) !== workspace) throw Error(workspace);
    const modules = join(workspace, 'node_modules');
    const slot = join(directory, String(index));
    const [from, to] = restore ? [slot, modules] : [modules, slot];
    if (!stat(from)) continue;
    if (!stat(from).isDirectory() || stat(to)) throw Error(from);
    renameSync(from, to);
  }
}

function prepare() {
  const root = process.cwd();
  if (linked && reusable(root)) return root;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  git('clone', '--quiet', '--shared', '--no-checkout', root, snapshot);
  git('-C', snapshot, 'update-ref', 'refs/remotes/origin/main', base);
  git('-C', snapshot, 'checkout', '--quiet', '--detach', head);
  if (!lock.equals(readFileSync(join(snapshot, 'package-lock.json')))) throw Error('当前锁文件与 HEAD 不一致');
  if (canCache && stat(cache)?.isDirectory() && stat(join(cache, marker))?.isFile()) {
    const savedKey = readFileSync(join(cache, marker), 'utf8');
    const saved = join(scratch, 'saved');
    if (/^[a-f0-9]{64}$/.test(savedKey)) renameSync(cache, saved);
    if (savedKey === key) {
      transfer(saved, true);
      if (reusable(snapshot)) return snapshot;
      transfer(saved, false);
    }
  }
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: snapshot, stdio: ['ignore', 2, 2],
  });
  verify(snapshot);
  return snapshot;
}

if (action === 'prepare') {
  process.stdout.write(prepare());
} else if (action === 'save' && canCache && !stat(cache)) {
  const pending = join(scratch, 'pending');
  mkdirSync(pending);
  transfer(pending, false);
  writeFileSync(join(pending, marker), key);
  renameSync(pending, cache);
}
