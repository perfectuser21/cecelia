import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

const [temporary, gitDir, commonDir, base] = process.argv.slice(2);
const scratch = realpathSync(temporary);
const snapshot = join(scratch, 'repo');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const linked = realpathSync(gitDir) !== realpathSync(commonDir);
const lock = readFileSync('package-lock.json');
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

function prepare() {
  const root = process.cwd();
  if (linked && reusable(root)) return root;
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  git('clone', '--quiet', '--shared', '--no-checkout', root, snapshot);
  git('-C', snapshot, 'update-ref', 'refs/remotes/origin/main', base);
  git('-C', snapshot, 'checkout', '--quiet', '--detach', head);
  if (!lock.equals(readFileSync(join(snapshot, 'package-lock.json')))) throw Error('当前锁文件与 HEAD 不一致');
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: snapshot, stdio: ['ignore', 2, 2],
  });
  verify(snapshot);
  return snapshot;
}

process.stdout.write(prepare());
