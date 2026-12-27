const CI = Object.freeze({
  name: 'ci', exact_paths: Object.freeze(['.github/workflows/ci.yml']),
  path_prefixes: Object.freeze(['scripts/ci/']),
});
const WORKTREE = Object.freeze({
  name: 'worktree', exact_paths: Object.freeze(['scripts/ops/cecelia-worktrees.sh',
    'scripts/dev/__tests__/accepted-worktree.test.mjs', 'scripts/dev/__tests__/janitor-daily.test.mjs',
    'scripts/dev/hooks/__tests__/worktree-manage-scan-main-guard.test.sh']),
  path_prefixes: Object.freeze(['scripts/dev/worktree/', 'scripts/ops/__tests__/cecelia-worktrees/', 'scripts/dev/__tests__/worktree/']),
});

const CI_TESTS = Object.freeze({
  name: 'ci_tests', exact_paths: Object.freeze(['scripts/ci/__tests__/basic-workflow.test.mjs',
    'scripts/ci/__tests__/basic-concurrency.test.mjs']),
  path_prefixes: Object.freeze(['scripts/ci/__tests__/director-ci/']),
});
const WORKTREE_TESTS = Object.freeze({
  name: 'worktree_tests', exact_paths: Object.freeze(['scripts/dev/__tests__/accepted-worktree.test.mjs',
    'scripts/dev/__tests__/janitor-daily.test.mjs', 'scripts/dev/hooks/__tests__/worktree-manage-scan-main-guard.test.sh']),
  path_prefixes: Object.freeze(['scripts/dev/__tests__/worktree/']),
});

export function automaticF1Domain(request) {
  if (!Array.isArray(request?.depends_on) || request.depends_on.length !== 0
    || typeof request.goal !== 'string' || typeof request.title !== 'string') return null;
  const removeExclusions = value => value.replace(/不(?:改|修改|涉及)\s*(?:Git\s*)?(?:工作树(?:治理)?|worktree|CI\s*(?:\/\s*CD)?|版本(?:声明|号)?)/giu, '');
  const goal = removeExclusions(request.goal.normalize('NFKC'));
  let text = removeExclusions(`${request.title}。${request.goal}`.normalize('NFKC'));
  text = text.replace(/[（(]([^()（）]*)[)）]/gu, (whole, content) =>
    /(?:改|修改|调整|修复|新增|删除|重构|变更|更新|维护|迁移|测试|检查|验证|核验)/u.test(content) ? whole : '');
  if (!/(?:改|修改|调整|修复|优化|验证|核验|检查|盘点|治理|测试|补)/u.test(text)
    || /(?:版本声明|版本号|版本同步|(?:更新|修改|调整|升级|变更).{0,6}版本)/u.test(text)
    || /(?:依赖|前提|等待|待.{0,30}(?:后|完成|成功)|(?:完成|结束|通过|成功|合并|发布)(?:之)?后|之后再|随后|先.{0,25}(?:再|后))/u.test(text)) return null;
  const domains = [
    [CI, /\bCI(?:\s*\/\s*CD)?\b/iu],
    [WORKTREE, /(?:工作树|\bworktree\b)/iu],
  ].filter(([, pattern]) => pattern.test(text));
  if (domains.length !== 1) return null;
  if (/(?:更新|维护|修改|调整|迁移|新增|删除|创建|修复).{0,16}(?:数据库|共享配置|前端|后端|凭据|网络配置)/u.test(text)) return null;
  const target = domains[0][0] === CI ? /\bCI(?:\s*\/\s*CD)?\b/iu : /(?:工作树|\bworktree\b)/iu;
  const detail = domains[0][0] === CI ? /(?:测试|用例|回归|检查|工作流|脚本|并发|触发|编辑|重复)/u
    : /(?:测试|用例|回归|盘点|治理|回收|分支|工作树|worktree|脚本|工具)/iu;
  const intent = /(?:改|修改|调整|修复|优化|验证|核验|检查|盘点|治理|测试|补)/u;
  if (!goal.split(/[。;,]/u).some(clause => target.test(clause) && detail.test(clause) && intent.test(clause))) return null;
  if (/(?:工作树|\bworktree\b|\bCI\b).{0,16}(?:及|和|与|以及)(?:共享|配置|数据库|前端|后端|部署|版本)/iu.test(text)) return null;
  if (/(?:还要|还需|另外|再|并(?!发)|同时还).{0,12}(?:修复|修改|重构|调整|变更|改进|更新|维护|迁移|新增|添加|删除|创建)/u.test(text)) return null;
  const goalActions = goal.replace(/(?:^|[。;,])\s*覆盖[^。;]*/gu, '');
  if (/(?:还要|还需|另外|再|并(?!发)|同时|以及).{0,12}(?:修复|修改|重构|调整|变更|改进|更新|维护|迁移|新增|添加|删除|创建)/u.test(`${request.title}。${goalActions}`)) return null;
  for (const clause of goalActions.split(/[。;,]/u)) {
    const actionable = clause.replace(/(?:仅|只)(?:修改|改)(?:对应|相关|专属)?(?:测试|回归测试|回归用例|用例)/gu, '')
      .replace(/不(?:改|修改|涉及)[^,，]*/gu, '');
    if (!/^\s*覆盖/u.test(actionable) && /(?:修复|修改|重构|调整|变更|改进|更新|维护|新增|删除|创建|迁移)/u.test(actionable)
      && !target.test(actionable)) return null;
  }
  const actions = text.replace(/(?:^|[。;,])\s*覆盖[^。;]*/gu, '')
    .replace(/(?:仅|只)(?:修改|改)(?:对应|相关|专属)?(?:测试|回归测试|回归用例|用例)/gu, '');
  const testsOnly = /(?:补充|补|新增|添加|编写|增加).{0,32}(?:测试|回归|用例)/u.test(actions);
  if (testsOnly && /(?:修复|修改|重构|调整|变更|改进)/u.test(actions)) return null;
  return testsOnly ? (domains[0][0] === CI ? CI_TESTS : WORKTREE_TESTS) : domains[0][0];
}

export function disjointF1Paths(left, right) {
  const valid = scope => Array.isArray(scope?.exact_paths) && scope.exact_paths.length > 0
    && Array.isArray(scope.path_prefixes ?? [])
    && [...scope.exact_paths, ...(scope.path_prefixes ?? [])].every(path => typeof path === 'string' && path.length > 0);
  if (!valid(left) || !valid(right)) return false;
  const ap = left.path_prefixes ?? [], bp = right.path_prefixes ?? [];
  return !left.exact_paths.some(path => right.exact_paths.includes(path) || bp.some(prefix => path.startsWith(prefix)))
    && !right.exact_paths.some(path => ap.some(prefix => path.startsWith(prefix)))
    && !ap.some(a => bp.some(b => a.startsWith(b) || b.startsWith(a)));
}

export function f1WriteSetContains(scope, paths) {
  if (!Array.isArray(paths) || paths.length === 0 || !Array.isArray(scope?.exact_paths)
    || !Array.isArray(scope?.path_prefixes)) return false;
  return paths.every(path => typeof path === 'string' && path.length > 0
    && !/[\\\p{Cc}]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')
    && (scope.exact_paths.includes(path) || scope.path_prefixes.some(prefix => path.startsWith(prefix))));
}
