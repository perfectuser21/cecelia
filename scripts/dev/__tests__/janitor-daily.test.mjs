import assert from 'node:assert/strict';
import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {nativeWorktreeFixture, WORKTREE_MANAGE} from './fixtures/native-worktree-fixture.mjs';

test('独立发行的 daily 从旧部署仓读取运维目标，仅从发行目录加载工作树回收器', t => {
  const f = nativeWorktreeFixture({cecelia: true});
  t.after(f.dispose);
  const release = join(f.base, 'fixed release');
  for (const file of ['ops/janitor.sh', 'ops/janitor-effects.sh', 'ops/cecelia-worktrees.sh',
    'dev/worktree/accepted_cleanup.py']) {
    const target = join(release, 'scripts', file);
    mkdirSync(dirname(target), {recursive: true});
    copyFileSync(resolve(WORKTREE_MANAGE, '../../..', file), target);
  }
  const entry = join(release, 'scripts/ops/janitor.sh');
  writeFileSync(entry, readFileSync(entry, 'utf8').replaceAll('/tmp', '$HOME/tmp'));
  mkdirSync(join(f.home, 'tmp'));
  const legacy = join(f.home, 'perfect21', 'cecelia-deploy-main');
  f.git('clone', '-q', '--local', f.repo, legacy);
  f.git('-C', legacy, 'remote', 'set-url', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  f.git('-C', legacy, 'branch', 'cp-legacy');
  const draft = join(legacy, '.prd-legacy');
  writeFileSync(draft, '旧仓独有内容');
  utimesSync(draft, 1, 1);
  const target = join(f.home, 'worktrees', 'cecelia', 'cp-preserved');
  f.git('worktree', 'add', '-qb', 'cp-preserved', target);
  const shellEnv = join(f.base, 'offline.sh');
  writeFileSync(shellEnv, `
tee() { cat; }
df() {
  if [ -e "$HOME/df-called" ]; then used=115712; else used=102400; fi
  touch "$HOME/df-called"
  echo "disk 204800 $used 89088 56% /"
}
docker() { return 1; }
cd() { builtin cd "$@" || return 1; export PATH="$BIN:$PATH"; }
curl() { return 1; }
`);
  writeFileSync(join(f.bin, 'gh'), `#!/bin/sh
echo '{"data":{"repository":{"nameWithOwner":"perfectuser21/cecelia","pullRequests":{"totalCount":0}}}}'
`);
  const daily = () => f.run('bash', [join(release, 'scripts/ops/janitor.sh'), '--mode', 'daily', '--dry-run'], {
    BASH_ENV: shellEnv, BIN: f.bin, JANITOR_ISOLATED_RELEASE: '1', DISK_PCT: '1', CECELIA_WORKTREE_APPLY: '1',
    GIT_DIR: join(f.repo, '.git'), GIT_WORK_TREE: f.repo,
  });
  const result = daily();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\[FAIL\]/);
  assert.match(result.stdout, /检测 1 个残留文件 \/ 清理 0/);
  assert.match(result.stdout, /\[6\/10\][^]*?未执行/);
  assert.doesNotMatch(result.stdout, /释放:|✓ 清理完|删除 1 个残留文件/);
  assert.match(result.stdout, /未删除/);
  assert.match(result.stdout, /当前: 115712\/204800|当前: 102400\/204800/);
  assert.match(result.stdout, /检测 1 \/ 清理 0 个孤儿分支/);
  assert.match(result.stdout, /"branch": "cp-preserved".*"action": "skip"/);
  assert.ok(existsSync(target));
  assert.equal(readFileSync(draft, 'utf8'), '旧仓独有内容');
  assert.equal(f.git('-C', legacy, 'rev-parse', 'cp-legacy'), f.git('rev-parse', 'main'));
  f.git('-C', legacy, 'remote', 'set-url', 'origin', 'https://github.com/example/other.git');
  assert.equal(daily().status, 1);
  f.git('-C', legacy, 'remote', 'set-url', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  const moved = legacy + '-moved';
  renameSync(legacy, moved);
  symlinkSync(moved, legacy);
  assert.equal(daily().status, 1);
  unlinkSync(legacy);
  f.git('remote', 'add', 'origin', 'https://github.com/perfectuser21/cecelia.git');
  f.git('worktree', 'add', '-qb', 'deployment', legacy);
  assert.equal(daily().status, 1);
});
