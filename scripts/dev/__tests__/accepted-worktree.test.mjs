import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {nativeWorktreeFixture, WORKTREE_MANAGE} from './fixtures/native-worktree-fixture.mjs';

const brain = resolve(WORKTREE_MANAGE, '../../../../packages/brain/scripts/cleanup-merged-worktrees.sh');
const repo = 'perfectuser21/cecelia';
const branch = 'cp-accepted';
const id = '23deac75-d0a4-4e65-8399-869726d70a90';

function receipts(branch, id, head, number) {
  const url = 'https://github.com/' + repo + '/pull/' + number;
  const receipt = {task_id: id, repo, pr_number: number, pr_url: url, head_sha: head};
  const task = {id, status: 'completed', payload: {repo: 'cecelia', branch}, result: {
    merged: true, pr_url: url, pr_state: 'MERGED',
    ship_candidate: {...receipt, branch, pr_state: 'OPEN', merged: false},
    ship_terminal: {...receipt, merge_sha: head, pr_state: 'MERGED', pending_criteria: []},
    handoff: {task_id: id, verdict: 'PASS', not_done: []},
  }};
  const pr = {number, html_url: url, merged: true, merged_at: '2020-01-01T00:00:00Z',
    merge_commit_sha: head, head: {ref: branch, sha: head, repo: {full_name: repo}},
    base: {ref: 'main', repo: {full_name: repo}}};
  return {task, pr};
}

function setup(t) {
  const f = nativeWorktreeFixture();
  t.after(f.dispose);
  const {git, home, bin, base} = f;
  const wt = join(home, 'worktrees', 'cecelia', branch);
  const marker = join(wt, '.dev-mode.' + branch);
  git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git');
  git('worktree', 'add', '-qb', branch, wt);
  git('-C', wt, 'commit', '--allow-empty', '-qm', 'accepted');
  const head = git('-C', wt, 'rev-parse', 'HEAD');
  const {task, pr} = receipts(branch, id, head, 42);
  writeFileSync(marker, 'dev\nbranch: ' + branch + '\ntask_id: ' + id + '\n');
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
case "$*" in *"/tasks/${id}"*) echo "$TASK";; *) exit 1;; esac
`, {mode: 0o755});
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$*" in
  *"repos/${repo}/pulls/42"*) echo "$PR";;
  *"--head cp-accepted "*"state,mergedAt,number"*) echo '{"state":"MERGED","mergedAt":"2020-01-01T00:00:00Z","number":42}';;
  "pr list"*"--head cp-accepted "*) echo 42;;
  *) exit 1;;
esac
`);
  const lock = join(base, 'cleanup.lock');
  function run(entry = 'dev', overrides = {}) {
    const args = entry === 'dev' ? [WORKTREE_MANAGE, 'cleanup'] : [brain];
    const result = f.run('bash', args, {REPO: f.repo, WORKTREE_BASE: join(home, 'worktrees'),
      CLEANUP_LOCK_DIR: lock, TASK: JSON.stringify(task), PR: JSON.stringify(pr), ...overrides});
    assert.equal(result.status, 0, result.stdout + result.stderr + result.error);
    return result.stdout;
  }
  return {...f, wt, marker, run, task, pr, head, lock};
}

for (const entry of ['dev', 'brain']) {
  test(entry + ' 保留未提交文件或 Git 锁', t => {
    const {git, wt, run} = setup(t);
    if (entry === 'dev') writeFileSync(join(wt, 'draft'), '未提交');
    else git('worktree', 'lock', wt);
    run(entry);
    assert.ok(existsSync(wt), '受保护工作树被删除');
    if (entry === 'dev') assert.equal(readFileSync(join(wt, 'draft'), 'utf8'), '未提交');
    else assert.match(git('worktree', 'list', '--porcelain'), /locked/);
  });

  test(entry + ' 验收通过后只回收一次，记录归属和可用空间变化', t => {
    const {git, wt, run, head, repo} = setup(t);
    const admin = git('-C', wt, 'rev-parse', '--absolute-git-dir');
    git('merge', '--ff-only', branch);
    git('-C', wt, 'fetch', '-q', repo, 'main');
    writeFileSync(join(admin, 'quickcheck-worktree.lock'), '');
    for (const key of ['core.sparseCheckout', 'core.sparseCheckoutCone', 'index.sparse']) {
      git('config', '--file', join(admin, 'config.worktree'), key, 'false');
    }
    assert.match(run(entry, {DRY_RUN: '1'}), /would-remove/);
    assert.ok(existsSync(wt));
    const output = run(entry);
    assert.ok(!existsSync(wt), output);
    const row = output.trim().split('\n').map(line => JSON.parse(line)).find(r => r.action === 'removed');
    assert.equal(row.path, wt);
    assert.equal(row.task_id, id);
    assert.equal(row.branch, branch);
    assert.ok(row.reason && Number.isInteger(row.free_bytes_delta));
    assert.equal(git('rev-parse', branch), head);
    assert.equal(git('branch', '--show-current'), 'main');
    assert.doesNotMatch(git('worktree', 'list'), /cp-accepted/);
    assert.doesNotMatch(run(entry), /"removed"/);
  });
}

const protections = {
  原单未知: f => rmSync(f.marker),
  未完成: f => { f.task.status = 'in_progress'; },
  交接未完成: f => { f.task.result.handoff.not_done.push('待验'); },
  不可信来源: f => f.git('remote', 'set-url', 'origin', 'https://github.com/other/cecelia'),
  分支锁: f => writeFileSync(join(f.repo, '.git', 'refs', 'heads', branch + '.lock'), ''),
  人工保留: f => writeFileSync(f.marker, 'human_hold: true\n', {flag: 'a'}),
  进程查询失败: f => writeFileSync(join(f.bin, 'lsof'), '#!/bin/sh\nexit 1\n', {mode: 0o755}),
  同级工作区引用: f => symlinkSync(join(f.wt, '.gitignore'), join(f.wt, '..', 'reference')),
  缺验收: f => { delete f.task.result.handoff; },
  尚有待验项: f => { f.task.result.ship_terminal.pending_criteria.push('待验'); },
  终态不匹配: f => { f.task.result.ship_terminal.head_sha = 'a'.repeat(40); },
  其他仓库: f => { f.pr.head.repo.full_name = 'other/cecelia'; },
  其他分支: f => { f.pr.head.ref = 'cp-other'; },
  同名旧提交: f => { f.pr.head.sha = 'b'.repeat(40); },
  未合并: f => { f.pr.merged = false; },
  保护期: f => { f.pr.merged_at = new Date().toISOString(); },
  本地新提交: f => f.git('-C', f.wt, 'commit', '--allow-empty', '-qm', 'local'),
  忽略文件: f => {
    mkdirSync(join(f.wt, '.cecelia'));
    writeFileSync(join(f.wt, '.cecelia', 'notes'), '本地数据');
  },
  开发锁: f => writeFileSync(join(f.wt, '.dev-lock.' + branch), '{}'),
  回收锁: f => mkdirSync(f.lock),
  外部引用: f => symlinkSync(f.wt, join(f.repo, 'linked')),
};
for (const [name, protect] of Object.entries(protections)) {
  test(name + ' 时保留工作树和分支', t => {
    const f = setup(t);
    protect(f);
    const before = f.git('show-ref', '--heads');
    const output = f.run();
    assert.ok(existsSync(f.wt), output);
    assert.equal(f.git('show-ref', '--heads'), before);
    assert.match(output, /"reason"/);
  });
}

test('进程占用工作树时保留', async t => {
  const f = setup(t);
  const child = spawn('sleep', ['60'], {cwd: f.wt});
  try {
    await once(child, 'spawn');
    const output = f.run();
    assert.ok(existsSync(f.wt), output);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
  }
});

test('保留指向工作树的大小写别名引用', t => {
  const f = setup(t);
  const alias = join(f.wt, '..', branch.toUpperCase());
  const link = join(f.repo, 'linked');
  symlinkSync(existsSync(alias) ? alias : f.wt, link);
  assert.ok(existsSync(link));
  const output = f.run();
  assert.ok(existsSync(link), output);
});

test('即使状态干净也保留未完成的 Git 合并和消息', t => {
  const f = setup(t);
  const admin = f.git('-C', f.wt, 'rev-parse', '--absolute-git-dir');
  f.git('commit', '--allow-empty', '-qm', 'pending');
  f.git('-C', f.wt, 'merge', '--no-ff', '--no-commit', 'main');
  assert.equal(f.git('-C', f.wt, 'status', '--porcelain'), '');
  const message = join(admin, 'MERGE_MSG');
  writeFileSync(message, '合并草稿');
  const output = f.run();
  assert.ok(existsSync(join(admin, 'MERGE_HEAD')), output);
  assert.equal(readFileSync(message, 'utf8'), '合并草稿');
});

test('QuickCheck 正在持锁时不回收', async t => {
  const f = setup(t);
  const admin = f.git('-C', f.wt, 'rev-parse', '--absolute-git-dir');
  const child = spawn('python3', ['-c', `
import fcntl, os, sys
with open(os.environ["LOCK"], "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print("ready", flush=True)
    sys.stdin.read()
`], {cwd: f.repo, env: {...f.env, LOCK: join(admin, 'quickcheck-worktree.lock')}});
  try {
    const [data] = await once(child.stdout, 'data');
    assert.equal(data.toString().trim(), 'ready');
    const output = f.run();
    assert.ok(existsSync(f.wt), output);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
  }
});

function dailyFixture(t) {
  const f = nativeWorktreeFixture({cecelia: true});
  t.after(f.dispose);
  const {base, bin, git, home} = f;
  git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git');
  const root = join(home, 'worktrees', 'cecelia');
  const entry = resolve(WORKTREE_MANAGE, '../../../ops/cecelia-worktrees.sh');
  for (const command of ['curl', 'gh']) {
    writeFileSync(join(bin, command), `#!/bin/sh
for arg do :; done
cat "$TMPDIR/${command}-\${arg##*/}"
`, {mode: 0o755});
  }
  function add(number, locked = false) {
    const owner = '23deac75-d0a4-4e65-8399-' + String(number).padStart(12, '0');
    const name = 'cp-daily-' + number;
    const path = join(root, name);
    git('worktree', 'add', '-qb', name, path);
    const init = f.shell('cd "$1" && bash "$2" init-or-check daily', [path, WORKTREE_MANAGE],
      {CECELIA_REPO: 'cecelia', CECELIA_TASK_ID: owner});
    assert.equal(init.status, 0, init.stdout + init.stderr);
    const lock = join(path, '.dev-lock.' + name);
    assert.equal(JSON.parse(readFileSync(lock)).task_id, owner);
    const marker = join(path, '.dev-mode.' + name);
    assert.ok(existsSync(marker), 'init-or-check 未保留锁释放后所需的归属证据');
    assert.ok(readFileSync(marker, 'utf8').split('\n').includes('task_id: ' + owner));
    if (!locked) renameSync(lock, join(base, 'released-' + name));
    git('-C', path, 'commit', '--allow-empty', '-qm', name);
    git('merge', '--ff-only', name);
    const head = git('rev-parse', name);
    const {task, pr} = receipts(name, owner, head, number);
    writeFileSync(join(f.env.TMPDIR, 'curl-' + owner), JSON.stringify(task));
    writeFileSync(join(f.env.TMPDIR, 'gh-' + number), JSON.stringify(pr));
    return {path, lock, head, name, marker};
  }
  function daily(overrides = {}, ...args) {
    const result = f.run('bash', [entry, ...args],
      {CLEANUP_LOCK_DIR: join(base, 'cleanup.lock'), ...overrides});
    assert.equal(result.status, 0, result.stdout + result.stderr + result.error);
    return result.stdout;
  }
  return {...f, root, add, daily, entry};
}

const apply = {CECELIA_WORKTREE_APPLY: '1'};

test('每日入口仅接受开关值 1，异常值保留可回收的工作树', t => {
  const f = dailyFixture(t);
  writeFileSync(join(f.bin, 'ps'), '#!/bin/sh\nprintf "fixture-process\\n"\n', {mode: 0o755});
  writeFileSync(join(f.bin, 'lsof'), '#!/bin/sh\nprintf "p%s\\0fcwd\\0n%s\\0\\n" "$PPID" "$PWD"\n', {mode: 0o755});
  const {path} = f.add(817);
  for (const value of ['true', '01']) {
    const output = f.daily({CECELIA_WORKTREE_APPLY: value});
    assert.match(output, /would-remove/);
    assert.ok(existsSync(path), `开关值 ${value} 不应回收工作树`);
  }
  const output = f.daily(apply);
  assert.ok(!existsSync(path), output);
});

test('每日入口拒绝未知参数，显式启用也不回收', t => {
  const f = dailyFixture(t);
  const {path} = f.add(818);
  for (const args of [['--dryrun'], ['--dry-run', '--apply']]) {
    const result = f.run('bash', [f.entry, ...args], apply);
    assert.equal(result.status, 2);
    assert.ok(existsSync(path));
  }
});

test('每日入口保留跨仓、其他项目工作树和独立开发目录的引用', t => {
  const f = dailyFixture(t);
  const roots = [join(f.home, 'perfect21'), join(f.home, 'worktrees'), f.worktrees];
  const links = roots.map((root, i) => {
    const {path} = f.add(819 + i);
    const project = join(root, 'zenithjoy');
    mkdirSync(project, {recursive: true});
    const link = join(project, 'consumer');
    symlinkSync(path, link);
    return link;
  });
  const extra = {CECELIA_REFERENCE_ROOTS: f.worktrees + ':' + f.repo};
  assert.doesNotMatch(f.daily(extra, '--dry-run'), /would-remove/);
  const output = f.daily({...apply, ...extra});
  assert.equal(output.match(/存在其他工作区引用/g)?.length, links.length, output);
  for (const link of links) assert.ok(existsSync(link), output);
});

test('每日入口无法扫描独立工作区时整批保留', t => {
  const f = dailyFixture(t);
  const candidates = [f.add(819), f.add(820)];
  const invalid = join(f.base, 'not-a-directory');
  writeFileSync(invalid, '未知');
  for (const root of [invalid, join(f.base, 'missing'), 'relative']) {
    const output = f.daily({...apply, CECELIA_REFERENCE_ROOTS: root});
    for (const {path} of candidates) assert.ok(existsSync(path), output);
  }
});

test('每日入口从 init-or-check 读取不同原单，单次扫描，显式回收后重跑安全', t => {
  const f = dailyFixture(t);
  const candidates = [f.add(41), f.add(42)];
  const before = f.git('show-ref', '--heads');
  const unknown = join(f.root, 'cp-unknown');
  mkdirSync(unknown);
  const draft = join(unknown, 'draft');
  writeFileSync(draft, '原稿');
  for (const output of [f.daily(), f.daily(apply, '--dry-run'), f.daily({...apply, DRY_RUN: '1'})]) {
    assert.equal(output.match(/would-remove/g)?.length, 2, output);
    for (const {path} of candidates) assert.ok(existsSync(path));
  }
  const probe = join(f.repo, 'shared', 'deep');
  mkdirSync(probe, {recursive: true});
  const python = f.shell('command -v python3').stdout.trim();
  writeFileSync(join(f.bin, 'python3'), `#!/bin/sh
case "$*" in
  *accepted_cleanup.py*) exec "$PY" -I "$TMPDIR/audit.py" "$@" ;;
  *) exec "$PY" "$@" ;;
esac
`, {mode: 0o755});
  writeFileSync(join(f.env.TMPDIR, 'audit.py'), `
import os, runpy, sys
def trace(event, args):
    if event in ("os.scandir", "os.listdir") and args[0] == os.environ["PROBE"]:
        with open(os.environ["VISITS"], "a") as log:
            log.write("1")
sys.addaudithook(trace)
sys.argv = sys.argv[next(i for i, arg in enumerate(sys.argv) if arg.endswith("accepted_cleanup.py")):]
runpy.run_path(sys.argv[0], run_name="__main__")
`);
  const visits = join(f.base, 'visits');
  const output = f.daily({...apply, PY: python, PROBE: probe, VISITS: visits});
  for (const {name, path, head} of candidates) {
    assert.ok(!existsSync(path), output);
    assert.equal(f.git('rev-parse', name), head);
  }
  assert.equal(readFileSync(visits, 'utf8'), '1');
  rmSync(join(f.bin, 'python3'));
  assert.doesNotMatch(f.daily(apply), /"removed"/);
  assert.equal(f.git('show-ref', '--heads'), before);
  assert.equal(readFileSync(draft, 'utf8'), '原稿');
});

test('每日入口保留未释放锁、旧标记、未知归属和查询失败的工作树', t => {
  const f = dailyFixture(t);
  const locked = f.add(41, true);
  const legacy = f.add(42);
  const missing = f.add(43);
  const failed = f.add(44);
  writeFileSync(legacy.marker, 'step_4_ship: done\n', {flag: 'a'});
  rmSync(missing.marker);
  rmSync(join(f.env.TMPDIR, 'gh-44'));
  const output = f.daily(apply);
  for (const file of [locked.lock, legacy.marker, missing.path, failed.path]) {
    assert.ok(existsSync(file), output);
  }
});

for (const command of ['lsof', 'git']) {
  test('每日入口保留在最终 ' + command + ' 检查时被深层引用的工作树', t => {
    const f = dailyFixture(t);
    const {path} = f.add(41);
    const dir = join(f.repo, 'other', 'nested');
    mkdirSync(dir, {recursive: true});
    const link = join(dir, 'late');
    const real = f.shell('command -v "$1"', [command]).stdout.trim();
    writeFileSync(join(f.bin, command), `#!/bin/sh
case "$*" in
  *" status --porcelain"*)
    if [ -f "$TMPDIR/first" ]; then ln -s "$TARGET" "$LINK"; else touch "$TMPDIR/first"; fi ;;
  *"-F0pfn"*) ln -s "$TARGET" "$LINK" ;;
esac
exec "$REAL" "$@"
`, {mode: 0o755});
    const output = f.daily({...apply, REAL: real, LINK: link, TARGET: path});
    assert.ok(existsSync(link), output);
    assert.ok(existsSync(path), output);
  });
}

test('每日入口识别主仓 init-or-check 默认创建的工作树，锁和心跳释放后回收', t => {
  const f = dailyFixture(t);
  const local = join(f.base, 'origin.git');
  f.git('clone', '--bare', '--local', f.repo, local);
  f.git('remote', 'set-url', 'origin', local);
  const created = f.run('bash', [WORKTREE_MANAGE, 'init-or-check', 'from-main'], {
    CECELIA_REPO: 'cecelia', CECELIA_TASK_ID: id, GIT_ALLOW_PROTOCOL: 'file', WORKTREE_BASE: undefined,
  });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const [light] = f.guardians();
  const {branch: name, worktree_path: path} = light;
  assert.equal(path, join(f.root, name));
  const lock = join(path, '.dev-lock.' + name);
  assert.equal(JSON.parse(readFileSync(lock)).task_id, id);
  f.git('remote', 'set-url', 'origin', 'https://github.com/' + repo + '.git');
  f.git('-C', path, 'commit', '--allow-empty', '-qm', name);
  f.git('merge', '--ff-only', name);
  const head = f.git('rev-parse', name);
  const {task, pr} = receipts(name, id, head, 45);
  writeFileSync(join(f.env.TMPDIR, 'curl-' + id), JSON.stringify(task));
  writeFileSync(join(f.env.TMPDIR, 'gh-45'), JSON.stringify(pr));
  f.daily(apply);
  assert.ok(existsSync(lock));
  renameSync(lock, join(f.base, 'released'));
  f.daily(apply);
  assert.ok(existsSync(path));
  renameSync(light.file, join(f.base, 'retired'));
  const output = f.daily(apply);
  assert.ok(!existsSync(path), output);
  assert.equal(f.git('rev-parse', name), head);
});
