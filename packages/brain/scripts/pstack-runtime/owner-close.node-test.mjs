import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  openSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  nativeWorktreeFixture,
  WORKTREE_MANAGE,
} from '../../../../scripts/dev/__tests__/fixtures/native-worktree-fixture.mjs';

function copyRuntime({ repo, git }) {
  const source = 'packages/brain/scripts/pstack-runtime';
  for (const item of [source, '.skills-source.json', 'scripts/dev/worktree']) {
    cpSync(fileURLToPath(new URL('../../../../' + item, import.meta.url)), join(repo, item), { recursive: true });
  }
  git('add', '.');
  git('commit', '-qm', 'runtime');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return join(repo, 'scripts/dev/worktree/worktree-manage.sh');
}

async function delivery(t, change, prepare, guardian = false) {
  const f = nativeWorktreeFixture({ cecelia: true });
  t.after(f.dispose);
  const { home, repo, bin, git } = f;
  const id = randomUUID(),
    routing = randomUUID();

  const remote = 'perfectuser21/cecelia';
  git('remote', 'add', 'origin', 'https://github.com/' + remote + '.git');
  writeFileSync(join(repo, '.gitignore'), '.dev-mode.*\n.dev-lock.*\nnode_modules/\n.cache/\n');
  const root = {
    name: 'fixture',
    version: '1.0.0',
    workspaces: ['packages/*'],
  };
  const demo = { name: 'demo', version: '1.0.0' };
  mkdirSync(join(repo, 'packages/demo'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify(root));
  writeFileSync(join(repo, 'packages/demo/package.json'), JSON.stringify(demo));
  writeFileSync(
    join(repo, 'package-lock.json'),
    JSON.stringify({
      name: root.name,
      version: root.version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': root,
        'packages/demo': demo,
        'node_modules/demo': { resolved: 'packages/demo', link: true },
      },
    }),
  );
  git('add', '.');
  git('commit', '-qam', 'base');
  const entry = copyRuntime(f);
  const base = git('rev-parse', 'HEAD');

  mkdirSync(join(repo, 'node_modules/demo'), { recursive: true });
  const session = randomUUID();
  const env = {
    ...f.env,
    CECELIA_REFERENCE_ROOTS: bin,
    CLAUDE_SESSION_ID: '',
    CODEX_THREAD_ID: session,
    CECELIA_REPO: 'cecelia',
    CECELIA_TASK_ID: id,
    CECELIA_ROUTING_RECEIPT_ID: routing,
    CECELIA_BASE_SHA: base,
    WATCHDOG_CLAIM_RECEIPT: join(home, 'claim'),
    CECELIA_PROJECT_DEPS: '1',
  };
  let branch = 'cp-close';
  const claim = {
    id,
    executor_kind: 'headed-session',
    claimed_at: new Date().toISOString(),
    claimed_by: 'interactive-dev-skill',
    claim_epoch: new Date().toISOString(),
    lease_seconds: 3600,
    lease_until: new Date(Date.now() + 3600000).toISOString(),
  };
  writeFileSync(env.WATCHDOG_CLAIM_RECEIPT, JSON.stringify(claim), {
    mode: 0o600,
  });
  const task = {
    ...claim,
    status: 'in_progress',
    task_type: 'dev',
    payload: {
      headed_manual: 'true',
      work_kind: 'coding_mutation',
      repo: 'cecelia',
      branch,
      base_sha: base,
      routing_receipt_id: routing,
    },
    result: {
      coding_pathway_selection: {
        actor: claim.claimed_by,
        playbook: 'bug-fix',
        source_revision: 'a'.repeat(40),
        acceptance: ['验收'],
      },
    },
  };
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh
set -- "$HOME"/worktrees/cecelia/cp-*
echo '${JSON.stringify(task)}' | jq --arg branch "$(basename "$1")" '.payload.branch=$branch'
`,
    { mode: 0o755 },
  );
  if (guardian) {
    execFileSync('bash', [entry, 'create', 'close'], {
      cwd: repo,
      env: {
        ...env,
        WORKTREE_BASE: join(home, 'worktrees'),
        GIT_ALLOW_PROTOCOL: 'file',
      },
      stdio: 'pipe',
    });
    branch = f.guardians()[0].branch;
  }
  const cwd = join(home, 'worktrees/cecelia', branch);
  const lock = join(cwd, '.dev-lock.' + branch);
  if (!guardian) {
    git('worktree', 'add', '-qb', branch, cwd);
    prepare?.({ ...f, cwd, lock, env, entry });
    execFileSync('bash', [join(cwd, 'scripts/dev/worktree/worktree-manage.sh'), 'init-or-check'], { cwd, env });
  }
  assert.ok(existsSync(lock));
  task.payload.branch = branch;
  if (guardian === 'released') {
    const light = f.guardians()[0];
    renameSync(light.file, join(home, 'released'));
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(light.guardian_pid, 0);
      } catch (e) {
        if (e.code === 'ESRCH') break;
        throw e;
      }
      await sleep(50);
    }
  }
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ ...root, version: '1.0.1' }));
  git('-C', cwd, 'commit', '-qam', 'candidate');
  const head = git('-C', cwd, 'rev-parse', 'HEAD');
  git('merge', '--ff-only', branch);
  const url = 'https://github.com/' + remote + '/pull/42';
  const receipt = {
    task_id: id,
    actor: claim.claimed_by,
    repo: remote,
    head_sha: head,
    pr_number: 42,
    pr_url: url,
  };
  Object.assign(task.result, {
    merged: true,
    pr_state: 'MERGED',
    pr_url: url,
    ship_candidate: { ...receipt, branch },
    ship_terminal: {
      ...receipt,
      merge_sha: head,
      pending_criteria: [],
      pr_state: 'MERGED',
    },
    handoff: { task_id: id, verdict: 'PASS', not_done: [] },
  });
  Object.assign(task, {
    status: 'completed',
    claimed_by: null,
    claimed_at: null,
  });
  const pr = {
    number: 42,
    html_url: url,
    merged: true,
    merged_at: '2020-01-01T00:00:00Z',
    merge_commit_sha: head,
    head: { ref: branch, sha: head, repo: { full_name: remote } },
    base: { ref: 'main', repo: { full_name: remote } },
  };
  const dependency = join(cwd, 'node_modules/demo');
  if (change && !prepare) assert.equal(realpathSync(dependency), join(cwd, 'packages/demo'));
  const firstRead = change?.({
    ...f,
    env,
    task,
    pr,
    cwd,
    lock,
    branch,
    dependency,
  });
  for (const [name, data] of [
    ['curl', task],
    ['gh', pr],
  ]) {
    writeFileSync(join(bin, name), "#!/bin/sh\necho '" + JSON.stringify(data) + "'\n", { mode: 0o755 });
  }
  if (typeof firstRead === 'function') firstRead();
  const returnOwner = () => {
    const result = f.run('bash', [join(cwd, 'scripts/dev/worktree/worktree-manage.sh'), 'return-owner'], env);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const state = returnOwner();
  return { ...f, cwd, lock, branch, head, state, returnOwner };
}

test('原生交付归还原锁，已有入口回收一次并保留分支', async (t) => {
  const { run, cwd, lock, branch, head, git, base, state, returnOwner } = await delivery(t);
  assert.equal(existsSync(lock), false, '结单后开发锁仍在 ' + JSON.stringify(state));
  assert.equal(state.status, 'archived');
  assert.ok(existsSync(join(state.archive, '.dev-lock.' + branch)));
  assert.equal(existsSync(join(cwd, 'node_modules')), false);
  assert.equal(returnOwner().status, 'protected');
  const cleanup = () =>
    run('bash', [WORKTREE_MANAGE, 'cleanup'], {
      CLEANUP_LOCK_DIR: join(base, 'cleanup'),
    });
  const first = cleanup();
  assert.equal(existsSync(cwd), false, first.stdout + first.stderr);
  assert.equal(cleanup().status, 0);
  assert.equal(git('rev-parse', branch), head);
});

test('默认初始化不安装整份依赖，原生结单仍归还本人锁', async (t) => {
  const { state, lock } = await delivery(
    t,
    ({ cwd }) => assert.equal(existsSync(join(cwd, 'node_modules')), false),
    ({ env }) => delete env.CECELIA_PROJECT_DEPS,
  );
  assert.equal(state.status, 'archived', JSON.stringify(state));
  assert.equal(existsSync(lock), false);
});

test('已有锁不会在补齐认领回执后补冻', async (t) => {
  const { lock, state } = await delivery(t, undefined, ({ cwd, env, entry }) => {
    execFileSync('bash', [entry, 'init-or-check'], {
      cwd,
      env: { ...env, WATCHDOG_CLAIM_RECEIPT: '' },
    });
  });
  assert.ok(existsSync(lock));
  assert.equal(state.status, 'protected');
});

test('不接管建锁前已有的同名依赖目录', async (t) => {
  const { lock, cwd, state } = await delivery(
    t,
    () => {},
    ({ cwd }) => {
      mkdirSync(join(cwd, 'node_modules'));
      writeFileSync(join(cwd, 'node_modules/private'), '保留');
    },
  );
  assert.equal(state.status, 'protected');
  assert.ok(existsSync(lock));
  assert.equal(readFileSync(join(cwd, 'node_modules/private'), 'utf8'), '保留');
});

for (const mode of ['released', 'active']) {
  test('真实 create 本人心跳' + mode, async (t) => {
    const { lock, state } = await delivery(t, () => {}, undefined, mode);
    assert.equal(existsSync(lock), mode === 'active', JSON.stringify(state));
    assert.equal(state.status, mode === 'active' ? 'protected' : 'archived');
  });
}

const protectedCases = {
  原始会话不符: ({ env }) => {
    env.CODEX_THREAD_ID = randomUUID();
  },
  替换认领回执: ({ env, home }) => {
    const copy = join(home, 'claim-copy');
    cpSync(env.WATCHDOG_CLAIM_RECEIPT, copy);
    renameSync(copy, env.WATCHDOG_CLAIM_RECEIPT);
  },
  仅交PR: ({ task }) => {
    task.payload.delivery_scope = 'pr_only';
  },
  未结束: ({ task }) => {
    task.status = 'in_progress';
  },
  旧监督状态: ({ home, task }) => {
    const dir = join(home, '.local/state/pstack');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, task.id + '.json'), JSON.stringify({ status: 'running' }));
  },
  ...Object.fromEntries(
    [
      '.codex-team1/artifacts',
      '.codex-team6/artifacts',
      '.codex-team6/worktrees',
      '.openclaw/workspace-sync',
      '.openmausbot/task-workspaces',
      '.local/share',
    ].map((root) => [
      root,
      ({ home, cwd }) => {
        mkdirSync(join(home, root), { recursive: true });
        symlinkSync(join(cwd, 'node_modules'), join(home, root, 'consumer'));
      },
    ]),
  ),
  软链引用根: ({ home, cwd }) => {
    mkdirSync(join(home, '.codex-team5'));
    mkdirSync(join(home, 'external'));
    symlinkSync(join(home, 'external'), join(home, '.codex-team5/artifacts'));
    symlinkSync(join(cwd, 'node_modules'), join(home, 'external/consumer'));
  },
  依赖内容修改: ({ cwd }) => writeFileSync(join(cwd, 'node_modules/.package-lock.json'), '用户修改'),

  合并复核时新增外链: ({ home, bin, pr, cwd }) => {
    const root = join(home, '.codex-team1/artifacts');
    mkdirSync(root, { recursive: true });
    return () =>
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh
if [ -f "$HOME/seen" ]; then
  ln -s '${join(cwd, 'node_modules')}' '${join(root, 'consumer')}'
else
  touch "$HOME/seen"
fi
echo '${JSON.stringify(pr)}'
`,
      );
  },
  回读短暂变成通过: ({ task, bin }) => {
    const passed = JSON.stringify(task);
    task.result.handoff.verdict = 'FAIL';
    return () =>
      writeFileSync(
        join(bin, 'curl'),
        `#!/bin/sh
if [ ! -e "$HOME/seen" ]; then
  touch "$HOME/seen"
  echo '${passed}'
else
  echo '${JSON.stringify(task)}'
fi
`,
      );
  },
  缺少终态: ({ task }) => {
    delete task.result.ship_terminal;
  },
  尚未合并: ({ pr }) => {
    pr.merged = false;
  },
  本地提交变化: ({ git, cwd }) => git('-C', cwd, 'commit', '--allow-empty', '-qm', 'local'),
  交接未通过: ({ task }) => {
    task.result.handoff.verdict = 'FAIL';
  },
  待验未清: ({ task }) => {
    task.result.ship_terminal.pending_criteria.push('保留');
  },
  原单接管: ({ task }) => {
    task.payload.headed_takeover = true;
  },
  路由漂移: ({ task }) => {
    task.payload.routing_receipt_id = randomUUID();
  },
  运行变化: ({ task }) => {
    task.payload.current_run_id = randomUUID();
  },
  合并提交不符: ({ pr }) => {
    pr.merge_commit_sha = 'f'.repeat(40);
  },
  '同分支其他 HEAD': ({ pr }) => {
    pr.head.sha = 'f'.repeat(40);
  },
  候选身份不符: ({ task }) => {
    task.result.ship_candidate.actor = 'other';
  },
  重建同内容锁: ({ lock, home }) => {
    const copy = join(home, 'replacement');
    cpSync(lock, copy);
    renameSync(copy, lock);
  },
  其他开发锁: ({ cwd }) => writeFileSync(join(cwd, '.dev-lock.other'), 'other'),
  'Git 工作树锁': ({ git, cwd }) => git('worktree', 'lock', cwd),
  脏文件: ({ cwd }) => writeFileSync(join(cwd, '.gitignore'), 'edited'),
  独有忽略文件: ({ cwd }) => {
    mkdirSync(join(cwd, '.cache'));
    writeFileSync(join(cwd, '.cache/private'), '保留');
  },
  树外中转链接穿过投影: ({ cwd, home, repo }) => {
    symlinkSync(join(cwd, 'node_modules'), join(home, 'alias'));
    symlinkSync(join(home, 'alias', 'demo'), join(repo, 'consumer'));
  },
  树外最终链接穿过投影: ({ dependency, home, repo }) => {
    symlinkSync(dependency, join(home, 'alias'));
    symlinkSync(join(home, 'alias'), join(repo, 'consumer'));
  },
  外部引用穿过投影: ({ dependency, repo }) => symlinkSync(dependency, join(repo, 'consumer')),
  相对引用穿过投影: ({ dependency, repo }) =>
    symlinkSync(relative(repo, join(dependency, 'entry')), join(repo, 'consumer')),
  别名引用穿过投影: ({ cwd, repo }) => {
    const alias = cwd.toUpperCase();
    symlinkSync(join(existsSync(alias) ? alias : cwd, 'node_modules/demo'), join(repo, 'consumer'));
  },
  外部引用: ({ cwd, repo }) => symlinkSync(cwd, join(repo, 'link')),
  在用文件: ({ cwd, t }) => {
    const fd = openSync(join(cwd, '.gitignore'), 'r');
    t.after(() => closeSync(fd));
  },
  替换投影: ({ dependency, home }) => {
    unlinkSync(dependency);
    symlinkSync(home, dependency);
  },
  新增依赖内文件: ({ cwd }) => writeFileSync(join(cwd, 'node_modules/private'), '保留'),
};
for (const [name, change] of Object.entries(protectedCases)) {
  test('保留原锁和依赖目录，' + name, async (t) => {
    const { lock, cwd, state } = await delivery(t, (f) => change({ ...f, t }));
    assert.ok(existsSync(lock));
    assert.ok(existsSync(join(cwd, 'node_modules')));
    assert.equal(state.status, 'protected');
  });
}
test('并发归还共享本轮双遍扫描，后续归还重新判断新增引用', () => {
  execFileSync('python3', ['-I', '-B', fileURLToPath(new URL('./reference_batch_test.py', import.meta.url))]);
});

test('进程快照期间新增的外链保留目标和原锁', async (t) => {
  const lsof = execFileSync('which', ['lsof'], { encoding: 'utf8' }).trim();
  const { lock, home, state } = await delivery(t, ({ home, bin, cwd }) => {
    mkdirSync(join(home, 'research'));
    for (let i = 0; i < 520; i++) mkdirSync(join(home, 'research', String(i)));
    writeFileSync(
      join(bin, 'lsof'),
      `#!/bin/sh
ln -s '${join(cwd, 'node_modules')}' "$HOME/research/consumer"
exec '${lsof}' "$@"
`,
      { mode: 0o755 },
    );
  });
  assert.ok(existsSync(join(home, 'research/consumer/demo')), JSON.stringify(state));
  assert.ok(existsSync(lock));
  assert.equal(state.status, 'protected');
});

test('心跳续期与释放重叠时不重建已移走的记录', t => {
  const f = nativeWorktreeFixture();
  t.after(f.dispose);
  const light = join(f.home, 'guardian.live');
  const original = JSON.stringify({ worktree_path: f.repo });
  writeFileSync(light, original);
  writeFileSync(join(f.bin, 'touch'), `#!/bin/sh
set -eu
for file do
  if [ "$file" = "$LIGHT" ] && [ ! -f "$LIGHT.saved" ]; then
    mv "$LIGHT" "$LIGHT.saved"
  fi
done
exec /usr/bin/touch "$@"
`, { mode: 0o755 });
  const script = join(WORKTREE_MANAGE, '..', 'dev-heartbeat-guardian.sh');
  const result = f.run('bash', [script, light], { LIGHT: light, HEARTBEAT_INTERVAL: '0.05' });
  assert.equal(readFileSync(light + '.saved', 'utf8'), original);
  assert.equal(existsSync(light), false, '已释放的心跳不能被重建');
  assert.equal(result.status, 0, result.stderr);
});
