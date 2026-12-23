import { describe, it, expect } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const sourceRoot = resolve(__dirname, '../../..');
function quickcheck(dod: string, file = 'DoD.md') {
  const root = mkdtempSync(join(tmpdir(), 'quickcheck-dod-'));
  const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null'};
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, {cwd: root, encoding: 'utf8', env});
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  try {
    for (const path of ['scripts/quickcheck.sh', 'scripts/lib/quickcheck-lock.sh', 'scripts/lib/worktree-node-modules.sh']) {
      mkdirSync(dirname(join(root, path)), {recursive: true});
      copyFileSync(join(sourceRoot, path), join(root, path));
    }
    git('init', '-q', '-b', 'main'); git('config', 'core.hooksPath', '/dev/null');
    git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid');
    git('add', '.'); git('commit', '-qm', 'fixture base');
    git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
    mkdirSync(dirname(join(root, file)), {recursive: true}); writeFileSync(join(root, file), dod);
    git('add', file); git('commit', '-qm', 'change only DoD');
    const result = spawnSync('bash', ['scripts/quickcheck.sh'], {cwd: root, encoding: 'utf8', env, timeout: 10000});
    expect(result.error).toBeUndefined();
    expect(result.stdout).not.toContain('▶ packages/');
    return result;
  } finally { rmSync(root, {recursive: true, force: true}); }
}

describe('quickcheck 不依赖旧验收文档和映射工具', () => {
  it.each(['DoD.md', 'sprints/fixture/DoD-release.md', '.dod.md'])('单独修改 %s 无需映射', file => {
    const result = quickcheck('- [ ] 合并后读回\n', file);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('本地准备检查通过');
  });
});
