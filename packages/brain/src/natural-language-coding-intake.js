import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { extensionlessFilename, readToonflowTargetList, readToonflowTargetOwners } from './lib/toonflow-target-scope.js';
import managedRepositories from '../scripts/fleet-worker/managed-coding-repositories.cjs';
import pool from './db.js';
import { createTask } from './actions.js';
import { broadcastTaskState } from './task-updater.js';
import { CHANGE_KINDS, normalizeRepoHint, ROUTER_VERSION } from './work-router.js';
import { loadRepositoryFacts } from './work-routing-store.js';
import { locateWorkspaceFileScope, previewWorkspaceFileScope } from './lib/workspace-exact-file-scope.js';

const { TOONFLOW, hasToonflowCodingScope } = managedRepositories;
const codingDocumentation = /开发文档|开发入口|贡献指南|本地测试入口|\b(?:readme|contributing)\b/iu;
const codingSubject = /代码|仓库|重构|登录页面|调度|源码|软件|网页|网站|接口|脚本|报错|\b(?:bug|repo|api|code|repository)\b/iu;
const changeRequest = /^(?:(?:请|帮我|麻烦|能不能)\s*)?(?:我想(?:让|修|改|重构|开发|实现|优化|做)|增加|新增|添加|补充|更新|修改|改|调整|修复|解决|重构|优化|实现|开发|更改|做一个|fix\b|update\b|add\b|refactor\b|improve\b|implement\b|please\s+(?:fix|update|add|refactor|improve|implement)\b)/iu;
const directedChangeRequest = /^(?:(?:请|帮我|麻烦|能不能|我想)\s*)?(?:给|为)(?:(?!提[出供几一两些]|列出|给出|建议|意见|方案|如何|怎么)[^，。；！？,.!?])+?(?:新增|添加|加(?:上|入|一个|一条)|补充|更新|修改|调整|修复|重构|实现|优化)(?!建议|意见|方案)/iu;
const repositoryLead = /^(?:(?:请|帮我|麻烦)[ \t]*)?在[ \t]*(?:GitHub[ \t]*)?仓库[ \t]*/iu;
const repositoryReference = /^[\w./:@-]{1,240}(?![\w./:@-])/u;
const repositorySlug = /^[\w.-]{1,100}\/[\w.-]{1,100}$/u;
const sourceFileTarget = /(?<![\w.-])[\w-]{1,100}\.(?:mdx?|json|ya?ml|[cm]?[jt]sx?|py|sh|go|rs)(?![\w.-])/iu;
const repositoryTerms = /代码|源码|仓库|\b(?:code|repo|repository)\b/giu;
const taskPrefix = /^(?:帮我)?(?:创建|记录|记一个|记个|新建|添加)(?:一个)?(?:任务|待办)[：:]\s*/u;
const analysisRequest = /^(?:(?:请|帮我|我想)\s*)?(?:先|只|只想|仅)?(?:看|查|分析|了解|调研|评估|解释|如何|怎么|为什么|investigate\b|analyze\b|review\b|how\b|why\b)/iu;
const readOnly = /(?:只读|仅分析|先分析|先评估|仅调研|不要(?:修?改|动|提交|写|派)|别(?:修?改|动|提交|写|派)|不(?:修改|改代码|写代码)|read.only|do not (?:change|modify|write)|don.t (?:change|modify|write))/iu;
// 仅豁免独立、明确的免等待陈述。疑问、双重否定和其他分句中的限制仍须保留。
const waivedWait = /^(?:不用|不要|无需|不需要|不必)再?(?:(?:等(?:待)?|先(?:跟|与|向|和))?(?:我们?|主理人|用户)的?(?:确认|批准|同意|拍板|许可|点头|授权)|先问过?(?:我们?|主理人|用户))$/u;
const approvalRequest = /(?:等待?|待|先(?:跟|与|向|和)|经(?:过)?|须|需|要|不用|不必|由|得到|获得|取得|征得|没有|请|让)(?:我们?|主理人)的?(?:确认|批准|同意|拍板|许可|点头|授权)|先(?:问过?(?:我们?|主理人)|让(?:我们?|主理人)(?:看|过目|审核))/u;
// 第三人称的“用户授权”和“不能修改”也常出现在待修复功能的描述里。
const instructionLead = /^(?:但是?|不过|并且?|且)?(?:请|你)?(?:仍|还|务必|暂时|现在|开工前|动手前|修改前)?/u;
const userApproval = /^(?:必须|须|需要?|要|得|未|没有)?先?(?:等待?|待|请|让|由|问过?|经过?|征得|获得|取得)?用户的?(?:确认|批准|同意|拍板|许可|点头|授权|看过|过目|审核)(?!的)/u;
const afterReview = /^(?:确认|批准|同意|许可|授权)(?:之?后|才)(?:才能?|再|方可|能)?(?:动手|执行|修复|修改|改)/u;
const forbidExecution = /^(?:绝对|先)?(?:不能|不得)(?:直接|实际)?(?:修复|改动?|修改|实施|执行|动手)/u;
const englishApproval = /\b(?:wait for (?:my|our) (?:approval|confirmation)|check with (?:me|us) first)\b/iu;

function awaitsApproval(text) {
  if (englishApproval.test(text)) return true;
  return text.split(/[，,。；;！!\n]/u).some(clause => {
    const statement = clause.replace(/\s+/gu, '');
    const instruction = statement.replace(instructionLead, '');
    if (waivedWait.test(instruction)) return false;
    return approvalRequest.test(statement) || userApproval.test(instruction)
      || afterReview.test(instruction) || forbidExecution.test(instruction);
  });
}

const adviceOrAnswerOnly = /(?:只|仅)(?:想|要)?(?:给出?|提供|列出)?(?:建议|意见)|(?:只|仅)在(?:这[条次]|本次)?(?:答复|回复|回答)|(?:建议|意见|回复|回答)(?:即可|就好)|\b(?:(?:only|just)\s+(?:(?:give|provide|offer|list|show|share)\s+)?(?:me\s+)?(?:some\s+)?suggestions?|(?:answer|reply|response)\s+only|only\s+in\s+(?:(?:this|the|your)\s+)?(?:answer|reply|response))\b/iu;
const investigationOnly = /(?:只|仅)(?:想|需|要)?(?:分析|解释|排查|调查|查|看)|先给我看/u;
const investigationFirst = /先(?:调查|排查)/u;
const thenRepair = /(?:再|然后)\s*(?:修复|修改)/u;
const noExecution = /(?:不要|不用|不必|别|暂不|禁止)(?:直接|实际)?(?:修复|改动?|修改|实施|执行|动手)/u;
const repairInquiry = /[？?]$|(?:建议|意见|方案)(?=[\s，。；！？,.!?;]|$)/u;
const knownRepoName = /(?:^|[^-\w/])(?:perfectuser21\/zenithjoy-toonflow|toonflow|zenithjoy-toonflow|cecelia|zenithjoy-workspace)(?![-.\w/])/iu;
const workspaceRepo = 'zenithjoy-workspace';
const workspaceSource = 'perfectuser21/' + workspaceRepo;
const zenithJoyDisplayName = /(?<![-\w/.])zenithjoy(?:[ \t]{1,8}workspace)?(?![-.\w/])/iu;
const bareWorkspaceName = /(?<![-\w/.])Workspace(?![-.\w/])/gu;
const genericWorkspacePrefix = /(?:\b(?:my|our|your|their|the|this|that|a|an|local|current)|(?:我|你|您|他|她|咱)(?:们)?的?|当前|本地)\s*$/iu;
const workspaceShortNames = new Set(['zenithjoy', 'workspace']);
const repositoryContext = /代码|仓库|源码|\b(?:repo|repository|source code|codebase)\b/iu;
const missingFieldsByRouteError = new Map([
  ['routing_map_scope_unresolved', 'map_scope'],
  ['routing_evidence_unavailable', 'base_revision'],
  ['toonflow_coding_master_unavailable', 'base_revision'],
  ['repo_unknown', 'repo'],
  ['agent_repo_unsupported', 'repo_delegation'],
]);

function mentionsWorkspaceDisplayName(text) {
  if (!codingDocumentation.test(text) && !repositoryContext.test(text)) return false;
  if (zenithJoyDisplayName.test(text)) return true;

  for (const { index } of text.matchAll(bareWorkspaceName)) {
    if (!genericWorkspacePrefix.test(text.slice(Math.max(0, index - 24), index))) return true;
  }
  return false;
}

function readRepositoryLead(text) {
  const prefix = text.match(repositoryLead)?.[0];
  if (!prefix) return null;
  const source = text.slice(prefix.length);
  const quoted = source.startsWith('`');
  const reference = source.slice(quoted ? 1 : 0).match(repositoryReference)?.[0];
  if (!reference) return null;
  const tail = source.slice(reference.length + (quoted ? 1 : 0));
  if (quoted && !tail.startsWith('`')) return null;

  const repoHint = normalizeRepoHint(reference);
  if (!repositorySlug.test(repoHint)) return null;
  const command = tail.slice(quoted ? 1 : 0).trimStart().replace(/^[，,]/u, '').trimStart();
  return { repoHint, command };
}

export function isWorkspaceRootAgentsIntent(input) {
  const lead = readRepositoryLead(input.trim().replace(/^\/dev\s+/u, '').replace(taskPrefix, ''));
  if (lead?.repoHint !== workspaceSource) return false;
  const { command } = lead;
  const rootFile = /根目录[ \t]*(?:`AGENTS\.md`|AGENTS\.md)(?![\w./\\-])/u.exec(command);
  if (!rootFile) return false;

  // Dotted names, dotfiles and path separators are file references regardless of extension.
  const references = (command.match(/[\w./\\%+@-]+/gu) ?? [])
    .filter(token => /[./\\%]/u.test(token) && /\w/u.test(token));
  if (references.length !== 1 || references[0] !== 'AGENTS.md') return false;

  // Explicit names without extensions can be quoted, joined to the root file, or introduced as files.
  const before = command.slice(0, rootFile.index);
  const after = command.slice(rootFile.index + rootFile[0].length);
  const quotedOrNamedFile = /`[\w-]+`|(?:文件|脚本)[ \t]*[`"'「“]?[\w-]/u;
  const additionalWriteTarget = /(?:另外|同时|另|再|并且|并)[ \t]*(?:修改|更新|编辑|修复|新增|创建|删除|移除|写入|移动)[ \t]*[`"'「“]?[\w-]/u;
  const precedingTarget = /[\w`"'」”][ \t]*(?:以及|还有|和|与|及|或|、|，|,)[ \t]*$/u;
  const followingTarget = /^[ \t]*(?:以及|还有|和|与|及|或|、|，|,)[ \t]*(?:根目录[ \t]*)?[`"'「“]?[\w-]/u;
  return !extensionlessFilename.test(command) && !quotedOrNamedFile.test(command)
    && !additionalWriteTarget.test(command) && !precedingTarget.test(before) && !followingTarget.test(after);
}

function allowsFileInference(options) {
  return options.mapScope === undefined && options.repoHint === undefined && options.sourceIdPrefix === undefined;
}

function isWorkspaceFileDescription(description) {
  const fault = /^(?:页面|登录|刷新|启动|离线|在线|提交|数据)?(?:加载|读取|写入|显示|渲染|保存|请求)?(?:失败|异常|错误|报错|超时|白屏|崩溃|无响应|异常退出|不生效)(?:问题)?$/u;
  if (fault.test(description)) return true;
  const assignment = /^(?:页面|按钮|菜单|表单|窗口|列表|导航栏)?(?:标题|名称|文案|文字|颜色|背景色|标签|提示语|默认值)(?:改为|设为|为)(\p{Script=Han}+)$/u.exec(description);
  if (!assignment) return false;
  const value = assignment[1];
  const deferred = /等我|待我|等待|待定|暂缓|暂不|审批|审核|批准|拍板|同意|确认后|^[^等待]*[等待].*确认/u;
  const extraInstruction = /仅|只|先|再|然后|接着|之后|随后|继续|同时|顺便|顺带|顺手|还|其他|改|调整|优化|修复|重构|执行|动手/u;
  return !deferred.test(value) && !extraInstruction.test(value);
}

function explicitFileTarget(command, workspace) {
  // Only one path and an optional short problem description; extra edit targets need an explicit scope.
  const target = command.replace(changeRequest, '').trim().replace(/[。！!]$/u, '');
  const marker = /^(文件|根目录)/u.exec(target)?.[0];
  const rest = target.slice(marker?.length ?? 0).trimStart();
  const path = /^(?:`([A-Za-z0-9_.+@/-]+)`|([A-Za-z0-9_.+@/-]+))/u.exec(rest);
  if (!path) return null;
  const suffix = rest.slice(path[0].length);
  if (suffix) {
    if (!/^(?:的|[ \t])/u.test(suffix)) return null;
    const description = suffix.trim().replace(/^的/u, '');
    if (!/^[\p{Script=Han}]+$/u.test(description) || /[与和或并另及]|修改|删除|更新|移除|创建|新增|添加/u.test(description)) return null;
    if (workspace && !isWorkspaceFileDescription(description)) return null;
  }
  const file = path[1] ?? path[2];
  if (marker === '根目录' && file.includes('/')) return null;
  return marker || path[1] || /[./]/u.test(file) ? file : null;
}

function hasRepositoryCommandTarget(command) {
  const target = command.replace(changeRequest, '');
  return codingDocumentation.test(target) || sourceFileTarget.test(target) || /白屏|崩溃|无响应|异常退出/u.test(target)
    || codingSubject.test(target.replace(repositoryTerms, ''));
}

// 只把明确放在修复动词或介词之后的 owner/repo 当作仓库；目标中的文件路径不参与推断。
function readNamedRepositoryRepair(text) {
  const lead = /^(?:(?:请|帮我|麻烦)[ \t]*)?(修复|给|为)[ \t]*(`?)([\w.-]{1,100}\/[\w.-]{1,100})\2[ \t]*(的|[里中](?:的|[ \t]*[，,])|修复)/u.exec(text);
  if (!lead || (lead[1] === '修复') === (lead[4] === '修复')) return null;
  const target = text.slice(lead[0].length).trimStart();
  return { repoHint: normalizeRepoHint(lead[3]), command: '修复' + target };
}

export function recognizeCodingRequest(input, classification, options = {}) {
  const text = input.trim().replace(/^\/dev\s+/u, '').replace(taskPrefix, '');
  const repair = readNamedRepositoryRepair(text);
  const repoLead = repair ?? readRepositoryLead(text);
  const command = repoLead?.command ?? text;
  const knownRepo = Boolean(repoLead) || knownRepoName.test(text) || mentionsWorkspaceDisplayName(text);
  const hasCodingDocumentation = codingDocumentation.test(text);
  const hasCodingSubject = hasCodingDocumentation || codingSubject.test(text);
  const coding = hasCodingSubject || knownRepo || options.repoHint || options.mapScope;
  const writeRequested = changeRequest.test(command) || directedChangeRequest.test(command);
  const first = investigationFirst.exec(text);
  const analysisOnly = awaitsApproval(text) || readOnly.test(text) || adviceOrAnswerOnly.test(text)
    || investigationOnly.test(text) || noExecution.test(text.replace(/\s+/gu, '')) || (repair != null && repairInquiry.test(text))
    || (first !== null && !thenRepair.test(text.slice(first.index)));
  if (!coding || ['query_status', 'create_goal'].includes(classification.type)
    || (!writeRequested && !analysisOnly && !analysisRequest.test(command) && !(knownRepo && hasCodingSubject))) return null;

  const type = !repair && knownRepo && hasCodingDocumentation
    ? 'capability_change'
    : { fix_bug: 'bugfix', create_feature: 'new_capability' }[classification.type] ?? 'capability_change';
  const workspace = repoLead?.repoHint === workspaceSource;
  const target = repoLead && writeRequested && !analysisOnly ? explicitFileTarget(command, workspace) : null;
  const file = workspace && (!allowsFileInference(options) || target === 'AGENTS.md') ? null : target;
  const toonflow = repoLead ? repoLead.repoHint === TOONFLOW.repo : /(?<![\w/-])(?:perfectuser21\/zenithjoy-toonflow|(?:zenithjoy-)?toonflow)(?![\w/-])/iu.test(text);
  const targets = toonflow && writeRequested && !analysisOnly ? readToonflowTargetList(command, file) : null;
  const clearTarget = repoLead
    ? Boolean(file || targets) || hasRepositoryCommandTarget(command)
    : Boolean(targets) || hasCodingSubject || ['fix_bug', 'refactor', 'create_feature'].includes(classification.type);
  return {
    write: writeRequested && !analysisOnly,
    changeKind: type,
    clearTarget,
    ...(repoLead && { repoHint: repoLead.repoHint }),
    ...(file && { file }),
    ...targets,
  };
}

function aliasesFor(fact) {
  return [...new Set([fact.repo, ...fact.aliases, fact.path, ...(fact.repo === TOONFLOW.registry ? ['toonflow'] : [])]
    .filter(Boolean).map(value => value.toLowerCase()))];
}

function matchRepository(hint, facts) {
  if (typeof hint !== 'string') return null;
  const normalized = normalizeRepoHint(hint).toLowerCase();
  const matches = facts.filter(fact => aliasesFor(fact).some(alias => normalizeRepoHint(alias) === normalized));
  return matches.length === 1 ? matches[0] : null;
}

function mentionedRepositories(input, facts) {
  const aliases = new Map();
  for (const fact of facts) {
    for (const alias of aliasesFor(fact).map(normalizeRepoHint)) {
      aliases.set(alias, !aliases.has(alias) || aliases.get(alias) === fact ? fact : null);
    }
  }

  const text = input.toLowerCase();
  const mentions = new Set();
  if (mentionsWorkspaceDisplayName(input)) {
    const canonical = aliases.has(workspaceRepo) ? workspaceRepo : 'perfectuser21/' + workspaceRepo;
    mentions.add(aliases.get(canonical) ?? null);
  }
  const httpsPrefix = '//github.com/';
  const sshPrefix = 'git@github.com:';
  for (const { 0: token, index } of text.matchAll(/[\w./-]+/gu)) {
    if (aliases.has(token) && !workspaceShortNames.has(token)) {
      mentions.add(aliases.get(token));
      continue;
    }
    const isHttps = token.startsWith(httpsPrefix) && text.slice(Math.max(0, index - 6), index) === 'https:';
    const isSsh = text.slice(Math.max(0, index - sshPrefix.length), index) === sshPrefix;
    const [owner, name, tail] = (isHttps ? token.slice(httpsPrefix.length) : token).split('/', 3);
    const explicit = isHttps || isSsh;
    if (!owner || !name || (!explicit && tail !== undefined)) continue;

    const shortName = name.endsWith('.git') ? name.slice(0, -4) : name;
    const slug = owner + '/' + shortName;
    if (explicit || aliases.has(slug) || aliases.has(shortName) || workspaceShortNames.has(shortName)) {
      mentions.add(aliases.get(slug) ?? null);
    }
  }
  return [...mentions];
}

async function findProject(projectId, fact) {
  if (!projectId && !fact) return null;
  const identity = 'COALESCE(repo_path, metadata->>\'repo_path\')';
  const aliases = fact ? aliasesFor(fact).flatMap(alias => (
    /^[\w.-]+\/[\w.-]+$/u.test(alias)
      ? [alias, 'https://github.com/' + alias, 'https://github.com/' + alias + '.git', 'git@github.com:' + alias + '.git']
      : [alias]
  )) : [];
  const query = projectId
    ? ['id::text = $1', projectId]
    : [`LOWER(${identity}) = ANY($1::text[]) AND status IN ('active','planning','in_progress')`, aliases];
  const { rows } = await pool.query(
    `SELECT id,name,${identity} AS repo_path FROM projects WHERE ${query[0]} LIMIT 2`, [query[1]],
  );
  return rows.length === 1 ? rows[0] : null;
}

export async function intakeCodingRequest(parsed, options, expectedScope) {
  const { originalInput, codingRequest } = parsed;
  const facts = await loadRepositoryFacts(pool);
  const hints = mentionedRepositories(originalInput, facts);
  if (codingRequest.repoHint) hints.push(matchRepository(codingRequest.repoHint, facts));
  if (options.repoHint) hints.push(matchRepository(options.repoHint, facts));
  const explicitProject = options.projectId ? await findProject(options.projectId) : null;
  if (explicitProject?.repo_path) hints.push(matchRepository(explicitProject.repo_path, facts));
  const fact = hints[0] && hints.every(candidate => candidate?.repo === hints[0].repo) ? hints[0] : null;
  const repo = fact?.repo === TOONFLOW.registry ? TOONFLOW.repo : fact?.repo ?? null;
  const managedToonflow = repo === TOONFLOW.repo;
  const targetPaths = managedToonflow && codingRequest.requestedPaths;
  const mapScope = options.mapScope ?? (managedToonflow ? [TOONFLOW.scope] : []);
  const changeKind = options.changeKind ?? codingRequest.changeKind;
  const missingContext = [];
  const project = explicitProject ?? (options.createProject !== false ? await findProject(null, fact) : null);
  if (!repo) missingContext.push('repo');
  if (options.projectId && !explicitProject) missingContext.push('project');
  if (!codingRequest.write) missingContext.push('write_authorization');
  if (codingRequest.write && !codingRequest.clearTarget) missingContext.push('change_target');
  const needsScope = repo && (!Array.isArray(mapScope) || !mapScope.length
    || mapScope.some(scope => typeof scope !== 'string' || !scope.trim())
    || (managedToonflow && !hasToonflowCodingScope(mapScope)));
  const canInfer = needsScope && missingContext.length === 0 && CHANGE_KINDS.includes(changeKind)
    && allowsFileInference(options);
  const workspaceRoot = canInfer && repo === workspaceRepo && isWorkspaceRootAgentsIntent(originalInput);
  const sourceRepo = canInfer && !workspaceRoot && (repo !== workspaceRepo || codingRequest.repoHint === workspaceSource)
    ? codingRequest.repoHint : null;
  const file = workspaceRoot ? 'AGENTS.md' : sourceRepo && codingRequest.file;
  if ((needsScope && !file) || (targetPaths && !codingRequest.requestedPathsComplete)) missingContext.push('map_scope');
  if (!CHANGE_KINDS.includes(changeKind)) missingContext.push('change_kind');
  const context = { originalInput, repo, missingContext };
  const created = { project: project ? { id: project.id, name: project.name, created: false } : null, tasks: [] };
  const result = status => {
    const investigate = repo && repo !== workspaceRepo && (!managedToonflow || targetPaths) && (codingRequest.repoHint || targetPaths) && missingContext.includes('map_scope');
    const nextStep = investigate ? { reason: 'unique_file_scope_required' } : null;
    return { parsed, created, codingIntake: { ...context, status, ...(nextStep && { nextStep }) } };
  };
  if (missingContext.length) return result('read_only');
  const missingScope = () => {
    missingContext.push('map_scope');
    return result('read_only');
  };
  if (options.createTasks === false) {
    if (targetPaths) {
      const targetScope = await readToonflowTargetOwners(pool, targetPaths);
      if (!targetScope) return missingScope();
      context.scopeEvidence = targetScope;
    } else if (file) {
      const owner = await previewWorkspaceFileScope(pool, repo, file, sourceRepo);
      if (!owner) return missingScope();
      if (sourceRepo) context.scopeEvidence = {
        file, nodeKey: owner.node_key, manifestVersionId: owner.manifest_version_id, projectionRunId: owner.projection_run_id,
      };
    }
    return result('ready');
  }

  const title = originalInput.trim().slice(0, 100);
  const projectId = project?.id ?? null;
  const goalId = options.goalId ?? null;
  const sourceIdFor = scope => 'coding-intent:' + createHash('sha256').update(JSON.stringify([
    options.sourceIdPrefix ?? 'coding-intent', repo, [...new Set(scope.map(key => key.trim()))].sort(),
    changeKind, projectId, goalId, originalInput,
  ])).digest('hex');

  async function persist(scope, db = pool, toonflowTargetScope) {
    const { task } = await createTask({
      source: 'conversation',
      source_id: sourceIdFor(scope),
      title,
      description: originalInput,
      priority: parsed.entities.priority || 'P1',
      project_id: projectId,
      goal_id: goalId,
      task_type: 'codex_dev',
      trigger_source: 'user_headed',
      allow_unscoped: true,
      mutation_intent: 'write',
      declared_domain: 'coding',
      declared_change_kind: changeKind,
      repo_hint: repo,
      map_scope_hint: scope,
      db,
    }, { toonflowTargetScope });
    return task;
  }

  try {
    if (!file && !targetPaths) {
      created.tasks.push(await persist(mapScope));
      return result('accepted');
    }

    const client = await pool.connect();
    let task;
    try {
      await client.query('BEGIN');
      // Serialize this original request independently of the current map owner.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${workspaceRoot ? 'workspace-root-agents' : 'registered-file-scope'}:${sourceIdFor([])}`]);
      if (targetPaths) {
        const targetScope = await readToonflowTargetOwners(client, targetPaths, true);
        if (!targetScope || (expectedScope && !isDeepStrictEqual(expectedScope, targetScope))) {
          await client.query('COMMIT');
          return missingScope();
        }
        task = await persist(mapScope, client, targetScope);
      } else {
        const owner = await locateWorkspaceFileScope(client, repo, file, sourceRepo);
        const changedSincePreview = expectedScope && (expectedScope.file !== file || expectedScope.nodeKey !== owner?.node_key
          || expectedScope.manifestVersionId !== owner?.manifest_version_id
          || expectedScope.projectionRunId !== owner?.projection_run_id);
        if (!owner || changedSincePreview) {
          await client.query('COMMIT');
          return missingScope();
        }
        const { rows } = await client.query(
          `SELECT receipt.source_id, receipt.map_scope
             FROM work_routing_receipts AS receipt
             JOIN tasks AS task ON task.id = receipt.task_id
            WHERE receipt.source = 'conversation' AND receipt.repo = $1
              AND receipt.change_kind = $2 AND receipt.router_version = $3
              AND receipt.canonical_task_type = 'codex_dev'
              AND task.title = $4 AND task.description = $5
              AND task.project_id IS NOT DISTINCT FROM $6::uuid AND task.goal_id IS NOT DISTINCT FROM $7::uuid
            FOR SHARE OF receipt`,
          [repo, changeKind, ROUTER_VERSION, title, originalInput, projectId, goalId],
        );
        const previous = rows.filter(row => Array.isArray(row.map_scope)
          && row.map_scope.every(key => typeof key === 'string')
          && row.source_id === sourceIdFor(row.map_scope));
        const priorScope = previous[0]?.map_scope;
        const ownershipChanged = sourceRepo && priorScope && (priorScope.length !== 1 || priorScope[0] !== owner.node_key);
        if (previous.length > 1 || ownershipChanged) {
          await client.query('COMMIT');
          return missingScope();
        }
        task = await persist(previous[0]?.map_scope ?? [owner.node_key], client);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    await broadcastTaskState(task.id);
    created.tasks.push(task);
    return result('accepted');
  } catch (error) {
    const reason = error.code ?? error.message;
    if (file && reason === 'work_route_idempotency_conflict') return missingScope();
    const field = missingFieldsByRouteError.get(reason);
    if (!field) throw error;
    missingContext.push(field);
    return result('read_only');
  }
}
