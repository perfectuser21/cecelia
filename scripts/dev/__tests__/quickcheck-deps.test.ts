import { expect, it } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

it('两个工作树独立恢复路由，重复运行可复用，锁变化后拒绝旧包', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qc-deps-'));
  const main = join(root, 'main');
  const peers = ['one', 'two'].map(name => join(root, name));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    TMPDIR: root, npm_config_offline: 'true', npm_config_cache: join(root, 'npm-cache') };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && !key.startsWith('GIT_CONFIG_')) delete env[key];
  delete env.MANUAL_UI_REPORT;
  delete env.MANUAL_UI_OUTPUT;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env });
  const check = (cwd: string) => promisify(execFile)('bash', ['scripts/quickcheck.sh'], { cwd, env });
  function put(path: string, content: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  function commit(cwd: string) {
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'fixture');
  }
  const manifest = { name: 'fixture', version: '1.0.0', workspaces: ['apps/*'] };
  const dashboard = { name: 'dashboard', version: '1.0.0', scripts: { build: 'node probe.cjs' },
    dependencies: { 'react-router-dom': '^7.0.0' } };
  function lock(cwd: string, version: string) {
    put(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': manifest, 'apps/dashboard': dashboard,
      'node_modules/dashboard': { resolved: 'apps/dashboard', link: true },
      'node_modules/react-router-dom': { version, resolved: 'file:dom-' + version + '.tgz',
        dependencies: { 'react-router': version } },
      'node_modules/react-router-dom/node_modules/react-router': { version, resolved: 'file:router-' + version + '.tgz' },
    } }));
  }
  try {
    const installs = join(root, 'installs');
    const npm = join(root, 'bin/npm');
    put(npm, `#!/bin/sh
if [ "$1" = ci ]; then echo ci >> "${installs}"; fi
exec "${execFileSync('which', ['npm'], {encoding: 'utf8'}).trim()}" "$@"
`);
    chmodSync(npm, 0o755);
    env.PATH = dirname(npm) + ':' + env.PATH;
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'fixture');
    git(main, 'config', 'user.name', 'fixture');
    git(main, 'config', 'user.email', 'fixture@example.invalid');
    for (const file of ['quickcheck.sh', 'lib/quickcheck-lock.sh', 'lib/worktree-node-modules.sh', 'lib/quickcheck-deps.mjs']) {
      const source = resolve(__dirname, '../..', file);
      if (!existsSync(source)) continue;
      const target = join(main, 'scripts', file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    put(join(main, '.gitignore'), 'node_modules/\n');
    put(join(main, 'package.json'), JSON.stringify(manifest));
    put(join(main, 'apps/dashboard/package.json'), JSON.stringify(dashboard));
    for (const version of ['7.0.0', '7.1.0']) {
      for (const [file, name] of [['dom', 'react-router-dom'], ['router', 'react-router']]) {
        const dir = join(root, file, 'package');
        put(join(dir, 'package.json'), JSON.stringify({ name, version,
          dependencies: file === 'dom' ? { 'react-router': version } : {} }));
        put(join(dir, 'index.js'), '');
        put(join(dir, 'dom.js'), 'module.exports = ' + JSON.stringify(version));
        execFileSync('tar', ['-czf', join(main, file + '-' + version + '.tgz'), '-C', dirname(dir), 'package']);
      }
    }
    put(join(main, 'scripts/ci/run-basic-check.mjs'), "import '../../apps/dashboard/probe.cjs';");
    lock(main, '7.0.0');
    commit(main);
    git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    put(join(main, 'apps/dashboard/probe.cjs'), `
      const router = require('node:module').createRequire(require.resolve('react-router-dom/package.json'));
      console.log('DOM=' + router('react-router/dom'));
    `.trim());
    put(join(main, 'scripts/ci/run-basic-check.mjs'), `
      import '../../apps/dashboard/probe.cjs';
      console.log('REPORT=' + process.env.MANUAL_UI_REPORT);
      console.log('OUTPUT=' + process.env.MANUAL_UI_OUTPUT);
    `.trim());
    commit(main);
    const stale = 'apps/dashboard/node_modules/react-router-dom/package.json';
    put(join(main, stale), '{"version":"6.30.4"}');
    for (const peer of peers) {
      git(main, 'worktree', 'add', '-qd', peer);
      put(join(peer, 'node_modules/local/keep'), peer);
    }
    const paths = new Set<string>();
    const results = await Promise.allSettled(peers.map(check));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      expect(result.value.stdout).toContain('DOM=7.0.0');
      for (const key of ['REPORT', 'OUTPUT']) {
        const path = result.value.stdout.split('\n').find(line => line.startsWith(key + '='))?.slice(key.length + 1);
        expect(path).toBeTruthy();
        paths.add(path!);
      }
    }
    expect(paths.size).toBe(4);
    for (const peer of peers) {
      const admin = git(peer, 'rev-parse', '--absolute-git-dir').toString().trim();
      execFileSync('python3', ['-B', '-c',
        'import sys, pathlib, accepted_cleanup as cleanup; cleanup.check_admin(*map(pathlib.Path, sys.argv[1:]))',
        peer, admin], { cwd: resolve(__dirname, '../worktree'), env });
    }
    const clean = join(root, 'installed');
    git(main, 'worktree', 'add', '-qd', clean);
    execFileSync('npm', ['ci', '--ignore-scripts'], { cwd: clean, env });
    const before = readFileSync(installs, 'utf8');
    const custom = await promisify(execFile)('bash', ['scripts/quickcheck.sh'], { cwd: clean,
      env: { ...env, MANUAL_UI_REPORT: 'chosen.json', MANUAL_UI_OUTPUT: 'chosen-dir' } });
    expect(custom.stdout).toContain('DOM=7.0.0');
    expect(custom.stdout).toContain('REPORT=chosen.json');
    expect(custom.stdout).toContain('OUTPUT=chosen-dir');
    expect(readFileSync(installs, 'utf8')).toBe(before);
    const [one, two] = peers;
    lock(one, '7.1.0');
    commit(one);
    expect((await check(one)).stdout).toContain('DOM=7.1.0');
    expect((await check(two)).stdout).toContain('DOM=7.0.0');
    lock(one, '7.2.0');
    commit(one);
    await expect(check(one)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('7.2.0') });
    expect(readdirSync(root).filter(name => name.startsWith('quickcheck.'))).toEqual([]);
    expect((await check(two)).stdout).toContain('DOM=7.0.0');
    for (const peer of peers) {
      expect(readdirSync(join(peer, 'node_modules'))).toEqual(['local']);
      expect(readFileSync(join(peer, 'node_modules/local/keep'), 'utf8')).toBe(peer);
      expect(existsSync(join(peer, 'apps/dashboard/node_modules'))).toBe(false);
    }
    expect(readFileSync(join(main, stale), 'utf8')).toBe('{"version":"6.30.4"}');
    expect(existsSync(join(main, 'node_modules'))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
