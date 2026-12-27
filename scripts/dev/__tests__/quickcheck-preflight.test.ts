import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const source = resolve(__dirname, '../../..');
const packages = [
  ['packages/brain', 'lint'],
  ['apps/dashboard', 'build'],
] as const;

function fixture(changes: string[], options: { directorFailure?: boolean; missingScript?: boolean; failure?: number; missingTool?: boolean; missingRunner?: boolean; noBase?: boolean; ownershipUnitFailure?: boolean; ownershipScannerFailure?: boolean; emptyOwnershipSuite?: boolean; scopedWorktree?: boolean; serialWorktree?: boolean; invalidSyntax?: boolean; scopeSmokeFailure?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qc-preflight-'));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  const put = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };
  try {
    for (const path of ['scripts/quickcheck.sh', 'scripts/lib/quickcheck-lock.sh', 'scripts/lib/worktree-node-modules.sh',
      'scripts/ci/run-basic-check.mjs', 'scripts/ci/ops-checks.mjs', 'scripts/ci/collect-scoped-tests.mjs']) {
      mkdirSync(dirname(join(root, path)), { recursive: true }); copyFileSync(join(source, path), join(root, path));
    }
    cpSync(join(source, 'scripts/offline-eval'), join(root, 'scripts/offline-eval'), {
      recursive: true, filter: path => !path.endsWith('__pycache__'),
    });
    put('.gitignore', 'marker.log\n');
    for (const [path, script] of packages) {
      put(`${path}/package.json`, JSON.stringify({ scripts: options.missingScript ? {} : {
        [script]: options.missingTool ? 'missing-quickcheck-tool' : `node check.cjs ${script}`,
        test: 'node forbidden.cjs',
        ...(path === 'apps/dashboard' ? { 'test:run': 'node runner-panel.cjs' } : {}),
      } }));
      put(`${path}/check.cjs`, `require('node:fs').appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, ${JSON.stringify(`${path}:${script}\n`)}); process.exit(${options.failure || 0});`);
      put(`${path}/forbidden.cjs`, 'throw new Error("local full unit suite must not run");');
    }
    put('apps/dashboard/runner-panel.cjs', `require('node:assert/strict').deepEqual(process.argv.slice(2), ['src/pages/live-monitor/RunnerSlotPanel.test.tsx']);
      require('node:fs').appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'scripts:runner-panel\\n');`);
    put('apps/api/package.json', JSON.stringify({ private: true, scripts: { test: 'node check.cjs' } }));
    put('apps/api/check.cjs', `require('node:assert/strict').deepEqual(process.argv.slice(2), ['features/navigation.test.ts', 'features/system/pages/FleetMonitor.test.tsx']);
      require('node:fs').appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'scripts:navigation\\n');`);
    // 真正执行 production runner 的 scripts 分支；边界命令只写隔离目录里的标记。
    put('packages/mcp-readonly/package.json', JSON.stringify({ scripts: { test: 'node check.cjs' } }));
    put('packages/mcp-readonly/check.cjs', `require('node:assert/strict').equal(process.argv[2], '__tests__/director.test.js');
      require('node:fs').appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'scripts:director\\n');
      process.exit(${options.directorFailure ? 24 : 0});`);
    if (changes.some(path => path.startsWith('packages/workflows/'))) {
      put('scripts/ci/__tests__/basic-n8n-retirement.test.mjs', 'import "node:test";');
      put('scripts/ci/__tests__/basic-workflow-health.test.mjs', 'import "node:test";');
    }
    if (changes.includes('scripts/ci/run-brain-deploy.sh')) {
      for (const test of ['auto-deploy', 'deploy-certification', 'deploy-preflight', 'deploy-routing']) {
        put(`scripts/ci/__tests__/basic-brain-${test}.test.mjs`, `import {appendFileSync} from 'node:fs';
          appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, '${test}\\n');`);
      }
    }
    put('scripts/ci/__tests__/basic-fixture.test.mjs', `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'scripts:node-test\\n');`);
    put('scripts/dev/check.mjs', `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'scripts:dev-tools\\n');`);
    put('scripts/facts-check.mjs', ''); put('scripts/check-version-sync.sh', '#!/bin/bash\nexit 0\n');
    put('.github/workflows/scripts/lint-migration-unique-version.cjs', '');
    put('scripts/test_skill_source_ownership.py', `import unittest

class OwnershipFixture(unittest.TestCase):
    def test_actual_ownership_unit(self):
        with open(${JSON.stringify(join(root, 'marker.log'))}, 'a', encoding='utf-8') as marker:
            marker.write('scripts:ownership-unit\\n')
        self.assertFalse(${options.ownershipUnitFailure ? 'True' : 'False'}, 'owned ownership unit failure')

def load_tests(loader, tests, pattern):
    if ${options.emptyOwnershipSuite ? 'True' : 'False'}:
        tests = unittest.TestSuite()
    if tests.countTestCases() == 0:
        raise RuntimeError('NO TESTS RAN: owned quickcheck fixture')
    return tests
`);
    put('scripts/skill_source_ownership.py', `with open(${JSON.stringify(join(root, 'marker.log'))}, 'a', encoding='utf-8') as marker:
    marker.write('scripts:ownership-scan\\n')
raise SystemExit(${options.ownershipScannerFailure ? 19 : 0})
`);
    if (options.scopedWorktree || options.serialWorktree) {
      for (const path of ['scripts/ci/check-director-f1-scope.mjs','packages/brain/src/workflow-foundation/director-f1-domains.js']) {
        mkdirSync(dirname(join(root,path)),{recursive:true}); copyFileSync(join(source,path),join(root,path));
      }
      const brain = JSON.parse(readFileSync(join(root,'packages/brain/package.json'),'utf8')); brain.type = 'module';
      put('packages/brain/package.json',JSON.stringify(brain));
      put('scripts/dev/__tests__/accepted-worktree.test.mjs', 'import "node:test";');
      put('scripts/dev/__tests__/scoped-process-fixture.test.mjs', `import {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(join(root,'marker.log'))}, 'scoped-worktree-check\\n'); process.exitCode = ${options.scopeSmokeFailure ? 1 : 0};`);
    }
    git('init', '-q', '-b', 'main'); git('config', 'core.hooksPath', '/dev/null');
    git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@example.invalid');
    git('add', '.'); git('commit', '-qm', 'base');
    if (!options.noBase) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    if (options.scopedWorktree) git('checkout','-qb','cp-f1scope-v1-worktree_tests-0123456789abcdef');
    if (options.serialWorktree) git('checkout','-qb','cp-serial-worktree');
    for (const path of changes) {
      if (path.endsWith('.test.mjs')) {
        if (options.invalidSyntax) { put(path, 'this is invalid javascript !'); continue; }
        put(path, `import {appendFileSync} from 'node:fs';
          appendFileSync(${JSON.stringify(join(root, 'marker.log'))}, 'changed-test\\n');
          process.exitCode = ${options.failure || 0};`);
      } else put(path, path.endsWith('.json') ? '{}\n' : options.invalidSyntax && path.endsWith('.sh') ? 'if then\n' : 'changed\n');
    }
    git('add', '.'); git('commit', '-qm', 'change');
    if (options.missingRunner) rmSync(join(root, 'scripts/ci/run-basic-check.mjs'));
    const result = spawnSync('bash', ['scripts/quickcheck.sh'], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
    expect(result.error).toBeUndefined();
    const markers = existsSync(join(root, 'marker.log')) ? readFileSync(join(root, 'marker.log'), 'utf8').trim().split('\n') : [];
    return { ...result, markers };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe('quickcheck 快速准备检查，完整单测由GitHub必需检查负责', () => {
  it('受限工作树测试校验冻结域、语法并运行隔离入口', () => {
    const result=fixture(['scripts/dev/__tests__/accepted-worktree.test.mjs'],{scopedWorktree:true});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.markers).toEqual(['changed-test','scoped-worktree-check']);
    expect(result.stdout).toContain('完整测试由必需 CI 验证');
  });
  it('旧串行工作树治理只对专属文件运行隔离入口', () => {
    const result=fixture(['scripts/ops/cecelia-worktrees.sh','scripts/dev/worktree/accepted_cleanup.py','scripts/dev/__tests__/accepted-worktree.test.mjs'],{serialWorktree:true});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.markers).toEqual(['changed-test','scoped-worktree-check']);
    const failure=fixture(['scripts/ops/cecelia-worktrees.sh'],{serialWorktree:true,scopeSmokeFailure:true});
    expect(failure.status).not.toBe(0);
    const invalid=fixture(['scripts/ops/cecelia-worktrees.sh'],{serialWorktree:true,invalidSyntax:true});
    expect(invalid.status).not.toBe(0);
    const mixed=fixture(['scripts/ops/cecelia-worktrees.sh','scripts/other.js'],{serialWorktree:true});
    expect(mixed.markers).not.toContain('scoped-worktree-check');
  });
  it('受限路径、语法或隔离入口出错时阻止交付', () => {
    for (const [paths,options] of [
      [['scripts/outside.js'],{scopedWorktree:true}],
      [['scripts/dev/__tests__/accepted-worktree.test.mjs'],{scopedWorktree:true,invalidSyntax:true}],
      [['scripts/dev/__tests__/accepted-worktree.test.mjs'],{scopedWorktree:true,scopeSmokeFailure:true}],
    ] as const) {
      const result=fixture([...paths],options);
      expect(result.status,result.stdout+result.stderr).not.toBe(0);
    }
  });
  it.each(packages)('仅运行改动包 %s 的 npm run %s', (path, script) => {
    const result = fixture([`${path}/changed.txt`]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers).toEqual([`${path}:${script}`]);
    expect(result.stdout).toContain('本地准备检查通过');
    expect(result.stdout).toContain('源码保底通过');
  });
  it.each(['apps/api/features/shared.ts', 'apps/api/package.json'])('共享看板输入%s运行Dashboard构建，不调用退役API类型检查', path => {
    const result = fixture([path]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers).toEqual(['apps/dashboard:build']);
  });
  it('多个改动包各跑一次准备命令，不触发test脚本', () => {
    const result = fixture(['packages/brain/a.js', 'packages/brain/b.js', 'apps/api/a.ts']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers.sort()).toEqual(['apps/dashboard:build', 'packages/brain:lint']);
  });
  it('部署脚本变更会运行路由、预检、认证和发布检查', () => {
    const result = fixture(['scripts/ci/run-brain-deploy.sh', 'scripts/ci/brain-deploy-preflight.mjs']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers.sort()).toEqual(['auto-deploy', 'deploy-certification', 'deploy-preflight', 'deploy-routing']);
  });
  const changedTest = 'scripts/ci/__tests__/basic-deploy-example.test.mjs';
  it('只改必需 CI 收集的测试时只跑变更测试', () => {
    const result = fixture([changedTest]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers).toEqual(['changed-test']);
  });
  it('部署测试故障必须在本地阻止推送', () => {
    const result = fixture([changedTest], { failure: 29 });
    expect(result.status).toBe(1);
    expect(result.markers).toEqual(['changed-test']);
    expect(result.stdout).toContain('push 被阻止');
  });
  it.each([
    'scripts/ci/unknown.sh', 'package-lock.json', 'packages/brain/package-lock.json',
    'other/unclassified', '.github/workflows/change.yml', 'packages/workflows/scripts/future.sh',
    'packages/workflows/scripts/compare-test.sh', 'packages/workflows/n8n/archive/example.json',
    'scripts/dev/__tests__/quickcheck-extra/nested.test.ts',
  ])(
    '定向测试混入 %s 时恢复全套', path => {
      const result = fixture([changedTest, path]);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.markers).toContain('changed-test');
      expect(result.markers).toContain('scripts:ownership-scan');
    });
  it.each(['scripts/ci/change.mjs', '.github/workflows/change.yml', 'package-lock.json', 'package.json'])('共享入口 %s 实际执行 scripts CI runner', path => {
    const result = fixture([path]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.markers).toEqual(['packages/brain:lint', 'scripts:director', 'scripts:node-test', 'scripts:navigation', 'scripts:runner-panel', 'scripts:dev-tools', 'scripts:ownership-unit', 'scripts:ownership-scan']);
  });
  it('共享入口的真实lint失败会阻止后续scripts检查和push', () => {
    const result = fixture(['scripts/ci/change.mjs'], { failure: 23 });
    expect(result.status).toBe(1);
    expect(result.markers).toEqual(['packages/brain:lint']);
    expect(result.stdout).toContain('exit=23');
    expect(result.stdout).toContain('push 被阻止');
    expect(result.stdout).not.toContain('本地准备检查通过');
  });
  it('Director 回归失败会阻止后续检查和推送', () => {
    const result = fixture(['scripts/ci/change.mjs'], { directorFailure: true });
    expect(result.status).toBe(1);
    expect(result.markers).toEqual(['packages/brain:lint', 'scripts:director']);
    expect(result.stdout).toContain('exit=24');
    expect(result.stdout).toContain('push 被阻止');
  });
  it.each(['unit', 'scanner'] as const)('所有权%s失败必须传播并阻止push', stage => {
    const result = fixture(['scripts/ci/change.mjs'], stage === 'unit'
      ? { ownershipUnitFailure: true } : { ownershipScannerFailure: true });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.markers).toEqual(['packages/brain:lint', 'scripts:director', 'scripts:node-test', 'scripts:navigation', 'scripts:runner-panel', 'scripts:dev-tools',
      'scripts:ownership-unit', ...(stage === 'scanner' ? ['scripts:ownership-scan'] : [])]);
    expect(result.stdout).not.toContain('本地准备检查通过');
  });
  it('owned Python fixture明确拒绝空测试集合，不依赖Python版本默认退出码', () => {
    const result = fixture(['scripts/ci/change.mjs'], { emptyOwnershipSuite: true });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain('NO TESTS RAN: owned quickcheck fixture');
    expect(result.markers).toEqual(['packages/brain:lint', 'scripts:director', 'scripts:node-test', 'scripts:navigation', 'scripts:runner-panel', 'scripts:dev-tools']);
    expect(result.stdout).not.toContain('本地准备检查通过');
  });
  it.each([{ missingScript: true }, { missingTool: true }, { failure: 17 }])('缺入口/工具或真实命令非零时阻止push：%j', options => {
    const result = fixture(['packages/brain/changed.txt'], options);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('本地准备检查通过');
    if ('failure' in options) {
      expect(result.markers).toEqual(['packages/brain:lint']);
      expect(result.stdout).toContain('exit=17');
    } else if ('missingScript' in options) expect(result.stdout + result.stderr).toContain('Missing script');
    else expect(result.stdout + result.stderr).toContain('missing-quickcheck-tool');
  });
  it('scripts入口缺失时阻止push', () => {
    const result = fixture(['scripts/ci/change.mjs'], { missingRunner: true });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('Cannot find module');
  });
  it('缺少真实diff基线时不能把异常当作无变更成功', () => {
    const result = fixture(['docs/change.md'], { noBase: true });
    expect(result.status).not.toBe(0);
  });
});
