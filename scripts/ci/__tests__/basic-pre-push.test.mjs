import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'pre-push-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  const put = (path, content) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const execute = (cmd, args) => spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  try {
    return run({ root, put, execute });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function prepush(content, brainChange = false) {
  return fixture(({ root, put, execute }) => {
    mkdirSync(join(root, 'scripts'));
    copyFileSync(join(source, 'scripts/pre-push-check.sh'), join(root, 'scripts/pre-push-check.sh'));
    put('packages/brain/package.json', '{"version":"1.0.0"}');
    for (const args of [['init', '-q', '-b', 'fixture'], ['config', 'core.hooksPath', '/dev/null'], ['config', 'user.name', 'fixture'], ['config', 'user.email', 'fixture@example.invalid'], ['add', '.'], ['commit', '-qm', 'base'], ['update-ref', 'refs/remotes/origin/main', 'HEAD']]) {
      const result = execute('git', args); assert.equal(result.status, 0, result.stderr);
    }
    put('.dod-fixture.md', content);
    if (brainChange) {
      put('packages/brain/index.js', 'export const changed = true;');
      assert.equal(execute('git', ['add', '.']).status, 0);
      assert.equal(execute('git', ['commit', '-qm', 'brain change']).status, 0);
    }
    return execute('bash', ['scripts/pre-push-check.sh']);
  });
}

test('pre-push 不要求旧文档格式或映射工具', () => {
  const result = prepush('- [ ] 历史条目\n  - Test: missing\n');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /DoD/);
});

test('旧文档不影响 pre-push 拦截未更新版本的 Brain 改动', () => {
  const result = prepush('- [ ] 历史条目\n', true);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /版本未更新/);
});
