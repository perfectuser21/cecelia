import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {nativeWorktreeFixture, WORKTREE_MANAGE} from './fixtures/native-worktree-fixture.mjs';

const brain = resolve(WORKTREE_MANAGE, '../../../../packages/brain/scripts/cleanup-merged-worktrees.sh');
const repo = 'perfectuser21/cecelia';
const branch = 'cp-accepted';
const id = '23deac75-d0a4-4e65-8399-869726d70a90';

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
  const url = 'https://github.com/' + repo + '/pull/42';
  const receipt = {task_id: id, repo, pr_number: 42, pr_url: url, head_sha: head};
  const task = {id, status: 'completed', payload: {repo: 'cecelia', branch}, result: {
    merged: true, pr_url: url, pr_state: 'MERGED',
    ship_candidate: {...receipt, branch, pr_state: 'OPEN', merged: false},
    ship_terminal: {...receipt, merge_sha: head, pr_state: 'MERGED', pending_criteria: []},
    handoff: {task_id: id, verdict: 'PASS', not_done: []},
  }};
  const pr = {number: 42, html_url: url, merged: true, merged_at: '2020-01-01T00:00:00Z',
    merge_commit_sha: head, head: {ref: branch, sha: head, repo: {full_name: repo}},
    base: {ref: 'main', repo: {full_name: repo}}};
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
