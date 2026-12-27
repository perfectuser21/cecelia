import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {nativeWorktreeFixture, WORKTREE_MANAGE} from './fixtures/native-worktree-fixture.mjs';

function fixture(t) {
  const f = nativeWorktreeFixture();
  t.after(f.dispose);
  const ops = join(f.repo, 'scripts/ops');
  mkdirSync(ops, {recursive: true});
  for (const file of ['janitor.sh', 'janitor-effects.sh']) {
    copyFileSync(resolve(WORKTREE_MANAGE, '../../../ops', file), join(ops, file));
  }
  f.git('remote', 'add', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  const init = join(f.base, 'offline.sh');
  writeFileSync(init, `
cd() { builtin cd "$@" || return 1; export PATH="$BIN:$PATH"; }
tee() { cat; }
find() { return 0; }
npm() { return 0; }
brew() { return 0; }
docker() { return 1; }
curl() { return 1; }
`);
  const trace = join(f.base, 'trace');
  const realGit = f.run('which', ['git']).stdout.trim();
  Object.assign(f.env, {REAL_GIT: realGit, TRACE: trace});
  writeFileSync(join(f.bin, 'git'), `#!/bin/sh
echo "git $*" >> "$TRACE"
if [ "$1 $2" = "worktree list" ] && [ -n "$FAIL_LIST" ]; then exit 1; fi
exec "$REAL_GIT" "$@"
`, {mode: 0o755});
  writeFileSync(join(f.bin, 'gh'), `#!/bin/sh
for arg do
  case "$arg" in branch=*) branch=\${arg#branch=} ;; esac
done
echo "gh $branch" >> "$TRACE"
[ -n "$branch" ] || exit 1
case "$branch" in
  cp-janitor-orphan) exit 1 ;;
  cp-auth) exit 4 ;;
  cp-empty) exit 0 ;;
  cp-invalid) echo '{'; exit 0 ;;
  cp-wrong) repo=example/other ;;
  cp-error) echo '{"errors":[{}],"data":{"repository":{"nameWithOwner":"perfectuser21/cecelia","pullRequests":{"totalCount":0}}}}'; exit 0 ;;
  cp-duplicate) count='1,"totalCount":0' ;;
  cp-invalid-number) count='0,"extra":NaN' ;;
  cp-open) count=1 ;;
  cp-false) count=false ;;
  cp-slow) exec sleep 20 ;;
  cp-moved|cp-late|cp-linked)
    if [ -f "$TRACE.$branch" ]; then
      case "$branch" in
        cp-moved) "$REAL_GIT" branch -f "$branch" main^ || exit 1 ;;
        cp-late) count=1 ;;
        cp-linked) "$REAL_GIT" worktree add -q "$HOME/late" "$branch" || exit 1 ;;
      esac
    fi
    touch "$TRACE.$branch" ;;
esac
printf '{"data":{"repository":{"nameWithOwner":"%s","pullRequests":{"totalCount":%s}}}}' "\${repo:-perfectuser21/cecelia}" "\${count:-0}"
`);
  function daily(apply = false, env = {}, status = 0) {
    writeFileSync(trace, '');
    const result = f.run('bash', [join(ops, 'janitor.sh'), '--mode=daily', ...apply ? [] : ['--dry-run']], {
      BASH_ENV: init, DISK_PCT: '1', BIN: f.bin, ...env,
    });
    assert.equal(result.status, status, result.stderr + result.stdout);
    return {output: result.stdout, calls: readFileSync(trace, 'utf8')};
  }
  return {...f, daily};
}

test('登记工作树和 PR 查询失败均保留', t => {
  const f = fixture(t);
  f.git('worktree', 'add', '-qb', 'cp-janitor-backed', join(f.base, 'linked tree'));
  f.git('branch', 'cp-janitor-orphan');
  for (const apply of [false, true]) {
    const {output, calls} = f.daily(apply);
    assert.match(output, /检测 0 \/ 清理 0 个孤儿分支/);
    assert.doesNotMatch(calls, /^gh .*cp-janitor-backed|^git branch -[dD]/m);
    assert.match(calls, /^gh .*cp-janitor-orphan/m);
    assert.match(output, /cp-janitor-orphan/);
    for (const name of ['cp-janitor-backed', 'cp-janitor-orphan']) {
      assert.equal(f.git('rev-parse', name), f.git('rev-parse', 'main'));
    }
  }
});

test('精确识别已合并分支，预览无删除，应用后重跑为空', t => {
  const f = fixture(t);
  f.git('switch', '-qc', 'cp-short');
  f.git('commit', '--allow-empty', '-qm', 'unmerged');
  f.git('switch', '-qc', 'cp-current', 'main');
  f.git('worktree', 'add', '--lock', '-qb', 'cp-locked', join(f.base, 'locked'));
  const eligible = ['cp-short-extra', 'worktree-ready', 'feature/a/b'];
  for (const name of [...eligible, 'other-cp-ready', 'cp-lock']) f.git('branch', name);
  f.git('worktree', 'add', '-q', join(f.base, 'second'), 'cp-lock');
  const before = f.git('show-ref', '--heads');
  const preview = f.daily();
  assert.match(preview.output, /检测 3 \/ 清理 0 个孤儿分支/);
  assert.doesNotMatch(preview.calls, /^git branch -[dD]|^gh (cp-short|cp-current|cp-lock|cp-locked|other-cp-ready)$/m);
  assert.equal(f.git('show-ref', '--heads'), before);
  const applied = f.daily(true);
  assert.match(applied.output, /检测 3 \/ 清理 3 个孤儿分支/);
  assert.equal(f.git('show-ref', '--heads'), before.split('\n').filter(line =>
    !eligible.some(name => line.endsWith(' refs/heads/' + name))).join('\n'));
  assert.match(f.daily(true).output, /检测 0 \/ 清理 0 个孤儿分支/);
});

test('开放 PR、无授权、空响应、错误仓、异常数据与超时均不删除', t => {
  const f = fixture(t);
  const names = ['auth', 'empty', 'invalid', 'wrong', 'duplicate', 'invalid-number', 'error', 'false', 'slow'];
  for (const name of [...names, 'open']) f.git('branch', 'cp-' + name);
  const before = f.git('show-ref');
  const {output, calls} = f.daily(true);
  assert.match(output, /检测 0 \/ 清理 0 个孤儿分支/);
  for (const name of names) assert.ok(output.includes('cp-' + name), output);
  assert.doesNotMatch(calls, /^git branch -[dD]/m);
  assert.equal(f.git('show-ref'), before);
});

test('复验期间新增工作树、出现开放 PR 或分支移动到另一已合并提交时均保留', t => {
  const f = fixture(t);
  f.git('commit', '--allow-empty', '-qm', 'second');
  for (const name of ['cp-late', 'cp-linked', 'cp-moved']) f.git('branch', name);
  const {calls} = f.daily(true, {}, 1);
  assert.doesNotMatch(calls, /^git branch -[dD]/m);
  assert.equal(f.git('rev-parse', 'cp-moved'), f.git('rev-parse', 'main^'));
  assert.equal(f.git('rev-parse', 'cp-late'), f.git('rev-parse', 'main'));
  assert.equal(f.git('-C', join(f.home, 'late'), 'branch', '--show-current'), 'cp-linked');
});

test('工作树登记不可读或本地仓身份不符时停止扫描', t => {
  const f = fixture(t);
  f.git('branch', 'cp-safe');
  const failed = f.daily(true, {FAIL_LIST: '1'}, 1);
  f.git('remote', 'set-url', 'origin', 'https://github.com/example/other.git');
  const wrong = f.daily(true, {}, 1);
  for (const {output, calls} of [failed, wrong]) {
    assert.doesNotMatch(calls, /^gh |^git branch -[dD]/m);
    assert.match(output, /\[FAIL\] 步骤8/);
  }
  assert.equal(f.git('rev-parse', 'cp-safe'), f.git('rev-parse', 'main'));
});

test('已合入 main 但未合入上游时尊重 Git 安全删除拒绝', t => {
  const f = fixture(t);
  f.git('branch', 'upstream');
  f.git('commit', '--allow-empty', '-qm', 'local');
  f.git('branch', 'cp-refused');
  f.git('branch', '--set-upstream-to=upstream', 'cp-refused');
  const {output, calls} = f.daily(true, {}, 1);
  assert.match(output, /检测 1 \/ 清理 0 个孤儿分支/);
  assert.match(output, /\[FAIL\] 步骤8/);
  assert.doesNotMatch(calls, /^git branch .*(-D|--force)/m);
  assert.equal(f.git('rev-parse', 'cp-refused'), f.git('rev-parse', 'main'));
});
