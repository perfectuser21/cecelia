import { createHash } from 'node:crypto';

const CI = Object.freeze({
  name: 'ci', exact_paths: Object.freeze(['scripts/ci/run-basic-check.mjs']),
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

const DOMAIN_RULES = Object.freeze({ ci:CI, worktree:WORKTREE, ci_tests:CI_TESTS, worktree_tests:WORKTREE_TESTS });

export function f1DomainByName(name) {
  return Object.hasOwn(DOMAIN_RULES, name) ? DOMAIN_RULES[name] : null;
}

export function f1ScopedBranch(request, scope) {
  if (scope?.domain_version !== 1 || !f1DomainByName(scope.domain)
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request?.request_id ?? '')) return null;
  const suffix = createHash('sha256').update(`${request.area_id}:${request.project_id}:${request.request_id}`).digest('hex').slice(0, 16);
  return `cp-f1scope-v1-${scope.domain}-${suffix}`;
}

// Bound parsing cost even for untrusted, highly ambiguous task descriptions.
function tokenized(value, words, separators = '') {
  const text = value.toLowerCase();
  if (text.length > 2200) return false;
  const reached = new Uint8Array(text.length + 1);
  reached[0] = 1;
  for (let i = 0; i < text.length; i++) {
    if (!reached[i]) continue;
    if (/\s/u.test(text[i]) || separators.includes(text[i])) reached[i + 1] = 1;
    for (const word of words) if (text.startsWith(word, i)) reached[i + word.length] = 1;
  }
  return reached[text.length] === 1;
}

const CI_MAIN = '仅为 只为 为 补充 补 新增 添加 编写 增加 验证 核验 检查 ci cd 工作流 脚本 构建 并发 编辑 元数据 触发 重复 策略 复合 事件 目标 分支 标题 正文 变更 不会 重跑 完整 的 缺失 相关 对应 专属 必要 回归 测试 用例 失败 异常 问题'.split(' ');
const TREE_MAIN = '仅为 只为 为 补充 补 新增 添加 编写 增加 验证 核验 检查 工作树 worktree 每日 历史 活跃 占用 回收 盘点 治理 管理 工具 开关 锁 清理 分支 异常值 有效值 无效值 保护 保留 仍 被 的 缺失 相关 对应 专属 必要 回归 测试 用例'.split(' ');
const CI_COVERAGE = '覆盖 同一次 同一 多次 编辑 既 改变 目标分支 目标 为 又 修改 标题 正文 时 人类 与 均 走 完整 必需 检查 以及 仅 同时 不 取消 已 在 运行 的 场景 情形 行为 结果 状态 条件 流程 输出 分支 测试 用例 事件 自动化 推送 变更 成功 失败 触发 重复 应 是否 ci cd pr main dependabot'.split(' ');
const TREE_COVERAGE = '覆盖 工作树 worktree 活跃 占用 被 锁定 未合并 干净 未跟踪 忽略 文件 目录 分支 保护 保留 回收 盘点 治理 开关 异常值 有效值 无效值 条件 结果 行为 状态 测试 用例 场景 情形 在 时 的 与 和 及 不 可 仍 应 等 为 true false'.split(' ');
const DELIVERY = '提交pr 独验 跟进检查 交付 提供测试 提供证据 提供日志 提供结果 提供 测试 实际模型证据 模型证据 证据'.split(' ');

function deliveryClause(value) {
  let text = value.toLowerCase().replace(/\s/gu, '');
  if (text.length > 2200) return false;
  text = text.replace(/^按(?:原生)?p-stack/u, '');
  const reached = new Uint8Array(text.length + 1);
  reached[0] = 1;
  for (let i = 0; i < text.length; i++) {
    if (!reached[i]) continue;
    for (const word of DELIVERY) {
      if (!text.startsWith(word, i)) continue;
      const end = i + word.length;
      if (end === text.length) return true;
      if ('、,，和及与'.includes(text[end])) reached[end + 1] = 1;
    }
  }
  return false;
}

export function automaticF1Domain(request) {
  if (!Array.isArray(request?.depends_on) || request.depends_on.length !== 0
    || typeof request.goal !== 'string' || typeof request.title !== 'string'
    || request.goal.length > 2000 || request.title.length > 160) return null;
  const removeExclusions = value => value.replace(/不(?:改|修改|涉及)\s*(?:Git\s*)?(?:工作树(?:治理)?|worktree|CI\s*(?:\/\s*CD)?|版本(?:声明|号)?)/giu, '');
  const goal = request.goal.normalize('NFKC').trim();
  const text = removeExclusions(`${request.title}。${goal}`.normalize('NFKC'));
  if (/(?:依赖|前提|等待|上游|才执行|(?:待|等).{0,30}(?:后|再|才|完成|成功)|(?:完成|结束|通过|成功|合并|合入|发布)(?:之|以)?后|之后|以后|随后|先.{0,25}(?:再|后|才))/u.test(text)
    || /(?:版本声明|版本号|版本同步|(?:更新|修改|调整|升级|变更).{0,6}版本)/u.test(text)) return null;
  if (/(?:数据库|迁移|共享配置|前端|后端|凭据|网络配置|部署脚本|发布脚本|登录页面|支付模块)/u.test(text)) return null;
  const domains = [[CI, /\bCI(?:\s*\/\s*CD)?\b/iu], [WORKTREE, /(?:工作树|\bworktree\b)/iu]]
    .filter(([, pattern]) => pattern.test(text));
  if (domains.length !== 1) return null;
  const domain = domains[0][0], target = domains[0][1];
  const mainTokens = domain === CI ? CI_MAIN : TREE_MAIN;
  const validMain = value => tokenized(value, mainTokens, domain === CI ? '/' : '');
  const title = request.title.normalize('NFKC').replace(/(?:任务|修复|优化|调整|改进|重构)/gu, '');
  if (!validMain(title)) return null;
  const sentences = goal.split(/[。;；]/u).map(part => part.trim()).filter(Boolean);
  if (!sentences.length) return null;
  const main = removeExclusions(sentences[0]);
  const testDirective = /^(?:仅为|只为|为|补充|补|新增|添加|编写|增加|验证|核验|检查)/u.test(main)
    && target.test(main) && /(?:测试|回归|用例)/u.test(main);
  if (testDirective) {
    const coverage = part => /^覆盖/u.test(part) && tokenized(part, domain === CI ? CI_COVERAGE : TREE_COVERAGE, domain === CI ? '0123456789,，、/' : '0123456789,，、');
    const testLimit = part => /^(?:仅|只)修改(?:对应|相关|专属)?测试(?:[,，]不改(?:工作流|生产代码)(?:和(?:工作流|生产代码))?)?$/u.test(part);
    const mainClauses = main.split(/[,，]/u).map(part => part.trim()).filter(Boolean);
    if (/(?:修复|修改|重构|调整|变更|改进|优化|更新|维护|迁移|删除|创建)/u.test(request.title)) return null;
    const primary = mainClauses[0], testWord = /(?:回归)?(?:测试|用例)/u.exec(primary);
    const direct = /^(?:补充|补|新增|添加|编写|增加|仅为|只为|为)/u.test(primary)
      && testWord && /^(?:回归)?(?:测试(?:用例)?|用例)$/u.test(primary.slice(testWord.index));
    const verification = /^(?:验证|核验|检查)/u.test(primary)
      && mainClauses.slice(1).some(part => /^补(?:充)?(?:缺失|相关|对应|专属|必要)?(?:的)?(?:回归)?(?:测试|用例)$/u.test(part));
    if (!direct && !verification) return null;
    const subject = domain === CI ? /(?:工作流|构建|并发|编辑|元数据|触发|重复|检查|策略)/u
      : /(?:盘点|回收|治理|管理|开关|锁|清理|占用|分支)/u;
    if (!subject.test(mainClauses[0]) || !validMain(mainClauses[0])) return null;
    if (/(?:还要|还需|另外|再|并(?!发)|同时还|顺便|一并|兼顾).{0,12}(?:修复|修改|重构|调整|变更|改进|优化|完善|改造|更新|维护|迁移|新增|添加|删除|创建|清理|清除|部署|发布|重启|安装|配置)/u.test(text)) return null;
    if (mainClauses.slice(1).some(part => !/^补(?:充)?(?:缺失|相关|对应|专属|必要)?(?:的)?(?:回归)?(?:测试|用例)$/u.test(part)
      && !coverage(part) && !/^在(?:隔离|本地|测试)?(?:夹具|环境)下(?:验证|核验)(?:true|false|异常值|有效值|无效值|仍|保留|等|[\s\d、,，])+$/iu.test(part) && !testLimit(part))) return null;
    if (sentences.slice(1).some(part => !coverage(part) && !testLimit(part) && !deliveryClause(part)
      && !/^调用现有(?:生产)?(?:策略|实现|入口|函数)(?:[,，]用例保持独立)?$/u.test(part))) return null;
    return domain === CI ? CI_TESTS : WORKTREE_TESTS;
  }
  if (sentences.length !== 1 || /(?:测试|回归|用例)/u.test(request.title)) return null;
  const implementation = domain === CI
    ? /^(?:仅|只)?(?:修复|调整|优化|修改|重构|改进)\s*(?:Cecelia\s*的)?\s*CI(?:\s*\/\s*CD)?\s*(?:的)?\s*(?:检查脚本|脚本)(?:失败|异常|问题|重复触发|重复执行)?$/iu
    : /^(?:仅|只)?(?:修复|调整|优化|修改|重构|改进)\s*(?:Cecelia\s*的)?\s*(?:Git\s*)?(?:工作树|worktree)\s*(?:的)?\s*(?:治理工具|治理|管理工具|回收工具|盘点工具)(?:失败|异常|问题)?$/iu;
  return implementation.test(main) ? domain : null;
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
    && (!['scripts/ci/__tests__/director-ci/', 'scripts/dev/__tests__/worktree/'].some(prefix => path.startsWith(prefix)) || path.endsWith('.test.mjs'))
    && (scope.exact_paths.includes(path) || scope.path_prefixes.some(prefix => path.startsWith(prefix))));
}
