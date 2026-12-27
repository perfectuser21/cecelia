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
exec "$REAL_GIT" "$@"
`, {mode: 0o755});
  writeFileSync(join(f.bin, 'gh'), `#!/bin/sh
echo "gh $*" >> "$TRACE"
exit 1
`);
  function daily(apply = false, env = {}) {
    writeFileSync(trace, '');
    const result = f.run('bash', [join(ops, 'janitor.sh'), '--mode=daily', ...apply ? [] : ['--dry-run']], {
      BASH_ENV: init, DISK_PCT: '1', BIN: f.bin, TRACE: trace, REAL_GIT: realGit, ...env,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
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
