import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readlinkSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../../', import.meta.url));
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-hooks-'));
  const env = { ...process.env, HOME: join(dir, 'home'), GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), VITEST: '', JEST_WORKER_ID: '' };
  for (const key of Object.keys(env)) if (key.startsWith('CECELIA_ROUTING_') || key.startsWith('GIT_') && key !== 'GIT_CONFIG_GLOBAL') delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  mkdirSync(env.HOME);
  const repo = join(dir, 'repo');
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, stdio: 'pipe' });
  mkdirSync(repo); git('init', '-q', '-b', 'main'); git('config', '--global', 'user.name', 'Hook fixture'); git('config', '--global', 'user.email', 'hooks@example.invalid');
  writeFileSync(join(repo, 'file.txt'), 'base\n'); git('add', '.'); git('commit', '-qm', 'base');
  const hook = (name, input, cwd = repo) => spawnSync('bash', [resolve(root, 'scripts/dev/hooks', name)], {
    cwd, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 10000,
  });
  try { run({ dir, env, repo, git, hook }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('新branch入口真实stdin：main代码写入拒绝，独立 cp 工作树仅需对应会话', () => fixture(({ dir, repo, git, hook, env }) => {
  assert.equal(hook('branch-protect.sh', { tool_name: 'Write', tool_input: { file_path: join(repo, 'code.js') } }).status, 2);
  const wt = join(dir, 'wt'), branch = 'cp-11021234-hook-fixture';
  git('worktree', 'add', '-q', '-b', branch, wt);
  const write = () => hook('branch-protect.sh', { tool_name: 'Write', tool_input: { file_path: join(wt, 'code.js') } }, wt);
  writeFileSync(join(wt, '.dev-mode.cp-11021234-other'), 'dev\n');
  assert.equal(write().status, 2);
  const init = spawnSync('bash', [resolve(root, 'scripts/dev/worktree/worktree-manage.sh'), 'init-or-check'], {
    cwd: wt, env: { ...env, CLAUDE_SESSION_ID: 'fixture' }, encoding: 'utf8',
  });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(write().status, 0);
  const file = join(wt, '.dev-lock.' + branch);
  const lock = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(join(wt, '.dev-mode.' + branch), 'dev\n');
  for (const changed of [{ branch: 'cp-other' }, { owner_session: '' }, { worktree_path: repo }]) {
    writeFileSync(file, JSON.stringify({ ...lock, ...changed }));
    assert.equal(write().status, 2);
  }
}));

test('受保护目录的文档沿用会话检查，根目录未勾选项不阻塞编辑', () => fixture(({ dir, git, hook }) => {
  const wt = join(dir, 'wt'), branch = 'cp-11021234-doc-fixture';
  git('worktree', 'add', '-q', '-b', branch, wt);
  mkdirSync(join(wt, 'hooks'));
  writeFileSync(join(wt, 'task-card.md'), '- [ ] 待验收\n');
  const edit = () => hook('branch-protect.sh', { tool_name: 'Edit', tool_input: { file_path: join(wt, 'hooks/DoD.md') } }, wt);
  assert.equal(edit().status, 2);
  writeFileSync(join(wt, '.dev-mode.' + branch), `dev\nbranch: ${branch}\n`);
  assert.equal(edit().status, 0);
  const legacy = 'dev\nbranch: ' + branch + '\nsession_id: CODEX_fixture\nprovider: codex\n';
  writeFileSync(join(wt, '.dev-lock.' + branch), legacy);
  assert.equal(edit().status, 2);
  writeFileSync(join(wt, '.dev-mode.' + branch), legacy + 'step_4_ship: done\n');
  assert.equal(edit().status, 0);
}));

test('新bash入口拒绝凭据内容复制和main源码重定向，安全读取放行', () => fixture(({ hook }) => {
  for (const command of ['cp ~/.credentials/private.env ./leak.env', 'echo changed > scripts/code.js']) {
    assert.equal(hook('bash-guard.sh', { tool_name: 'Bash', tool_input: { command } }).status, 2);
  }
  assert.equal(hook('bash-guard.sh', { tool_name: 'Bash', tool_input: { command: 'git status --short' } }).status, 0);
}));

test('新main-repo入口拒绝主树Edit但允许linked worktree', () => fixture(({ dir, repo, git, hook }) => {
  assert.equal(hook('main-repo-write-guard.sh', { tool_name: 'Edit', cwd: repo }).status, 2);
  const wt = join(dir, 'wt'); git('worktree', 'add', '-q', '-b', 'cp-fixture', wt);
  assert.equal(hook('main-repo-write-guard.sh', { tool_name: 'Edit', cwd: wt }, wt).status, 0);
}));

test('其他会话的心跳不限制调度和后台命令', () => fixture(({ repo, hook }) => {
  mkdirSync(join(repo, '.cecelia/lights'), { recursive: true });
  writeFileSync(join(repo, '.cecelia/lights/private.live'), '{}');
  assert.equal(hook('dev-mode-tool-guard.sh', { tool_name: 'ScheduleWakeup', cwd: repo }).status, 0);
  assert.equal(hook('dev-mode-tool-guard.sh', { tool_name: 'Bash', cwd: repo, tool_input: { run_in_background: true } }).status, 0);
  assert.equal(hook('dev-mode-tool-guard.sh', { tool_name: 'Bash', cwd: repo, tool_input: { run_in_background: false } }).status, 0);
}));

function install({ repo, env }) {
  return spawnSync('bash', [resolve(root, 'scripts/install-global-hooks.sh')], { cwd: repo, env, encoding: 'utf8', timeout: 10000 });
}

test('初装与复装均保护默认分支，普通分支与无标记 cp 可以提交', () => fixture(context => {
  const { repo, env, git } = context;
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('tag', 'main');
  for (const round of [1, 2]) {
    const installed = install(context);
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(readlinkSync(join(env.HOME, '.git-hooks/pre-commit')), resolve(root, 'scripts/dev/hooks/pre-commit'));
    for (const branch of ['main', 'master', 'trunk', 'topic', 'cp-11021234-precommit']) {
      git('checkout', '-q', '-B', branch);
      const result = spawnSync('git', ['commit', '--allow-empty', '-qm', 'fix: fixture'], { cwd: repo, env, encoding: 'utf8' });
      const blocked = ['main', 'master', 'trunk'].includes(branch);
      assert.equal(result.status, blocked ? 1 : 0, `第${round}次安装 ${branch} ${result.stderr}`);
      if (blocked) assert.match(result.stderr, /PRE-COMMIT/);
    }
  }
}));

test('克隆时重命名远端仍保护默认分支', () => fixture(context => {
  const { dir, env, git, repo } = context;
  git('branch', '-m', 'trunk');
  const clone = join(dir, 'clone');
  git('clone', '-q', '-o', 'upstream', repo, clone);
  const installed = install(context);
  assert.equal(installed.status, 0, installed.stderr);
  const result = spawnSync('git', ['commit', '--allow-empty', '-qm', 'fix: fixture'], { cwd: clone, env, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /PRE-COMMIT/);
}));

test('自定义全局路径保持生效', () => fixture(context => {
  const { env, git } = context;
  git('config', '--global', 'core.hooksPath', '/custom/hooks');
  assert.notEqual(install(context).status, 0);
  assert.equal(git('config', '--global', '--get', 'core.hooksPath').toString().trim(), '/custom/hooks');
  assert.equal(existsSync(join(env.HOME, '.git-hooks/pre-commit')), false);
}));

for (const kind of ['文件', '符号链接']) {
  test(`安装保留自定义钩子${kind}`, () => fixture(context => {
    const { env } = context;
    const target = join(env.HOME, '.git-hooks/pre-commit');
    mkdirSync(join(env.HOME, '.git-hooks'));
    if (kind === '文件') writeFileSync(target, 'custom');
    else symlinkSync('custom', target);
    assert.notEqual(install(context).status, 0);
    assert.equal(kind === '文件' ? readFileSync(target, 'utf8') : readlinkSync(target), 'custom');
  }));
}

test('退休Engine目录变更不再要求独立CONFIG标签，正常PR标题放行', () => fixture(({ repo, git, hook }) => {
  git('checkout', '-q', '-b', 'cp-11021234-retire-engine');
  mkdirSync(join(repo, 'packages/engine'), { recursive: true });
  writeFileSync(join(repo, 'packages/engine/legacy.txt'), 'retirement fixture\n');
  git('add', '.'); git('commit', '-qm', 'refactor: retire engine');
  const result = hook('bash-guard.sh', { tool_name: 'Bash', tool_input: {
    command: 'gh pr create --title "refactor: retire legacy package" --body "fixture"',
  } });
  assert.equal(result.status, 0, result.stderr);
}));
