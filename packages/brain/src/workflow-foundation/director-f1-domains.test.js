import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { automaticF1Domain, disjointF1Paths } from './director-f1-domains.js';

describe('Director F1 自动功能域', () => {
  const ci = { title: 'CI 检查', goal: '修复 CI 脚本失败。', depends_on: [] };
  const tree = { title: '工作树盘点', goal: '修复工作树治理。', depends_on: [] };
  it('识别明确互斥的受控域', () => {
    expect(automaticF1Domain(ci)?.name).toBe('ci');
    expect(automaticF1Domain(tree)?.name).toBe('worktree');
    expect(disjointF1Paths(automaticF1Domain(ci), automaticF1Domain(tree))).toBe(true);
  });
  it('无需输入路径或排除词即可识别单一受控域', () => {
    expect(automaticF1Domain({title:'CI 检查',goal:'验证 CI 的元数据编辑不会重跑完整检查，补缺失的回归用例',depends_on:[]})?.name).toBe('ci_tests');
    expect(automaticF1Domain({title:'工作树盘点',goal:'验证历史工作树盘点保护仍被占用的分支，补缺失的回归用例',depends_on:[]})?.name).toBe('worktree_tests');
    expect(automaticF1Domain({title:'补充 CI 复合编辑事件的回归测试',goal:'仅为 CI 并发策略补回归测试。覆盖同一次编辑既改变 PR 目标分支为 main 又修改标题正文时，人类与 Dependabot 均走完整必需检查，以及仅同时修改标题正文时不取消已在运行的检查。调用现有生产策略，用例保持独立。仅修改对应测试，不改工作流和生产代码。按原生 P-Stack 提交 PR、独验、跟进检查和交付，提供测试及实际模型证据。',depends_on:[]})?.name).toBe('ci_tests');
    expect(automaticF1Domain({title:'CI 测试',goal:'补充 CI 回归测试，并修复生产实现。',depends_on:[]})).toBeNull();
  });
  it('未知、跨域和有依赖均保持串行', () => {
    expect(automaticF1Domain({ ...ci, goal: '优化 CI/CD 和工作树。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '修复 CI。还要给工作树加测试。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, title: '工作树与 CI', goal: '修复 CI。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '修复 CI，更新版本声明。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '参考 CI 报告，修改前端样式。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '修改前端样式。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '补充 CI 测试。覆盖编辑场景，还要修改生产实现。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '补充 CI 测试。覆盖编辑场景，并修改生产实现。' })).toBeNull();
    expect(automaticF1Domain({ ...ci, goal: '补充 CI 测试，另外新增生产代码。' })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流失败；更新数据库迁移脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'工作树治理',goal:'修复工作树治理并更新共享配置',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流失败，同时更新数据库迁移脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流失败，更新数据库迁移脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复工作树治理及共享配置',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'数据库迁移完成后修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流，依赖数据库迁移完成',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'数据库迁移完成之后修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'待数据库迁移成功后修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'等上游 PR 合入后修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'迁移落地以后修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流、部署脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流和发布脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流，完善部署脚本',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 回归测试，清理环境',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 回归测试并清理环境',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试并优化登录页面',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试。覆盖场景，顺便优化登录页面',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试。覆盖场景，优化登录页面',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试，验证上游 PR 落地才执行',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试及登录页面测试',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'测试任务',goal:'补充 CI 测试，补支付模块测试',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 并发回归测试。提交时同步修改认证模块。',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 并发回归测试。调用现有脚本清理环境。',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 并发回归测试（修改用户服务）',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 测试',goal:'补充 CI 并发回归测试。覆盖用户服务流程。',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 支付测试',goal:'补充 CI 并发回归测试。',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复 CI 工作流',goal:'补充 CI 并发回归测试',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'工作树测试',goal:'补充工作树回收测试清理分支',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'工作树回收测试',goal:'修复工作树治理',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'CI 并发测试',goal:'修复 CI 工作流',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流（同步更新数据库脚本）',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ title:'修复任务',goal:'修复 CI 工作流，维护数据库配置',depends_on:[] })).toBeNull();
    expect(automaticF1Domain({ ...ci, depends_on: ['a'] })).toBeNull();
  });
  it('长且有歧义的未知描述在有界时间内保持串行', () => {
    const moduleUrl = new URL('./director-f1-domains.js', import.meta.url).href;
    const script = `import { automaticF1Domain } from ${JSON.stringify(moduleUrl)};
      const request = { title: 'CI 测试', goal: '补充 CI ' + '检查'.repeat(900) + '未知测试', depends_on: [] };
      if (automaticF1Domain(request) !== null) process.exit(1);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 2000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
  });
  it('精确路径与前缀重叠时不能并发', () => {
    expect(disjointF1Paths({ exact_paths: ['scripts/ci/a'], path_prefixes: [] }, automaticF1Domain(ci))).toBe(false);
    expect(disjointF1Paths({ exact_paths: ['other'], path_prefixes: ['scripts/'] }, automaticF1Domain(ci))).toBe(false);
    const ciTests = automaticF1Domain({title:'CI 测试',goal:'补充 CI 并发回归测试',depends_on:[]});
    const treeTests = automaticF1Domain({title:'工作树测试',goal:'补充工作树回收测试',depends_on:[]});
    expect(disjointF1Paths(automaticF1Domain(ci), ciTests)).toBe(false);
    expect(disjointF1Paths(automaticF1Domain(tree), treeTests)).toBe(false);
  });
});

describe('冻结写集核验', () => {
  it('拒绝域外及不安全路径，包括重命名旧路径', async () => {
    const { f1WriteSetContains } = await import('./director-f1-domains.js');
    const scope = automaticF1Domain({title:'CI 检查',goal:'修复 CI 脚本',depends_on:[]});
    expect(f1WriteSetContains(scope, ['scripts/ci/a.mjs', 'scripts/ci/run-basic-check.mjs'])).toBe(true);
    expect(f1WriteSetContains(scope, ['scripts/ci/a.mjs', 'scripts/dev/worktree/x'])).toBe(false);
    expect(f1WriteSetContains(scope, ['scripts/ci/../dev/worktree/x'])).toBe(false);
    expect(f1WriteSetContains(scope, [])).toBe(false);
    expect(f1WriteSetContains(scope, ['scripts/ci/__tests__/director-ci/new.test.mjs'])).toBe(true);
    expect(f1WriteSetContains(scope, ['scripts/ci/__tests__/director-ci/uncollected.js'])).toBe(false);
  });
});
