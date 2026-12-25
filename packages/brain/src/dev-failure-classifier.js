export const DEV_FAILURE_CLASS = {
  TRANSIENT: 'transient',    // 暂时性错误：CI flaky、网络波动、限流
  CODE_ERROR: 'code_error',  // 代码错误：编译失败、测试失败
  AUTH: 'auth',              // 权限/认证错误
  RESOURCE: 'resource',      // 资源不足
  ENV_BROKEN: 'env_broken',  // 容器环境结构性故障：skill 未部署 / 二进制缺失（重试无意义）
  NEVER_STARTED: 'never_started', // 进程从未启动：派发前被拒（如 S2 锚点执法拒绝点火），环境重试无意义
  UNKNOWN: 'unknown',        // 无法识别
};

// ============================================================
// 失败模式
// ============================================================

const TRANSIENT_PATTERNS = [
  // Watchdog / liveness_dead — OOM 或进程被系统抢占，属环境问题非代码 bug
  /liveness_dead/i,
  /\[watchdog\]/i,
  /watchdog.*reason|reason.*liveness/i,
  /process\s+not\s+found.*probe/i,
  // CI flaky
  /ci.*flaky|flaky.*test/i,
  /test.*timeout|timeout.*test/i,
  /runner.*unavailable|no.*runner/i,
  /workflow.*cancelled|cancelled.*workflow/i,
  /job.*cancelled/i,
  /exceeded.*timeout/i,
  // 网络类
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ENETUNREACH/i,
  /connection\s+refused|connection\s+reset/i,
  /network\s+error|socket\s+hang\s+up/i,
  /ECONNRESET/i,
  /service\s+unavailable|bad\s+gateway/i,
  /upstream\s+connect\s+error/i,
  // 限流 / API 重试
  /too\s+many\s+requests/i,
  /rate\s+limit/i,
  /429/,
  /overloaded/i,
  /resource\s+exhausted/i,
  /quota\s+exceeded/i,
  // GitHub API 临时错误
  /secondary\s+rate\s+limit/i,
  /abuse\s+detection/i,
  // 通用暂时性
  /temporarily\s+unavailable/i,
  /retry\s+later/i,
];

// code_error：代码/CI 错误，可重试（带上次失败信息）
const CODE_ERROR_PATTERNS = [
  // 编译失败
  /TypeScript.*error|tsc.*error|compilation.*failed/i,
  /build.*failed|npm.*build.*failed/i,
  /syntax\s+error/i,
  /Cannot\s+find\s+module/i,
  /Module\s+not\s+found/i,
  /SyntaxError:/i,
  /ReferenceError:/i,
  // 测试失败
  /test.*failed|tests.*failed/i,
  /FAIL\s+packages?\/|FAIL\s+src\//i,
  /vitest.*failed|jest.*failed/i,
  /assertion.*failed|AssertionError/i,
  /expect.*received|expected.*received/i,
  /\d+\s+tests?\s+failed/i,
  // CI/PR 失败
  /ci.*failed|CI.*check.*failed/i,
  /check.*failed.*required/i,
  /merge.*conflict/i,
  /pr.*review.*changes.*requested/i,
  // DevGate 失败
  /DevGate.*failed|facts.check.*failed/i,
  /version.*sync.*failed/i,
  /dod.*mapping.*failed/i,
  // Lint / 格式
  /eslint.*error|lint.*failed/i,
  /prettier.*failed/i,
];

// auth：权限类，不重试
const AUTH_PATTERNS = [
  /permission\s+denied|access\s+denied|unauthorized/i,
  /EACCES|EPERM/i,
  /authentication\s+failed|auth\s+error/i,
  /invalid.*api.*key|api.*key.*invalid/i,
  /forbidden/i,
  /token.*expired|expired.*token/i,
  /not\s+authorized/i,
  /ssh.*denied|publickey.*denied/i,
];

// resource：资源类，不重试
const RESOURCE_PATTERNS = [
  /ENOMEM|out\s+of\s+memory/i,
  /disk\s+full|no\s+space\s+left/i,
  /ENOSPC/i,
  /oom\b/i,
  /killed.*memory|memory.*killed/i,
];

// env_broken：容器环境结构性故障（skill / 二进制 / 配置缺失）。
// 触发场景：worker 接到 `/dev <PRD>` 但镜像里没装 dev skill，claude 输出
// "Unknown skill: dev. Did you mean new?" 然后 end_turn 退出。dispatch 报 success
// 但任务无任何产出 → 重试只会无限复现同一故障 → 必须 quarantine 等人修复部署链。
const ENV_BROKEN_PATTERNS = [
  /Unknown\s+skill\s*:/i,
  /Did\s+you\s+mean\s+\S+\?/i,
];

// never_started：进程从未启动（派发前被拒，如 S2 锚点执法拒绝点火）——1dfa40f7 下游闸口。
// 必须先于 TRANSIENT 匹配：never_started 失败文本常含 [watchdog] 前缀，会被
// /\[watchdog\]/i 误吞成 transient（= liveness_dead 环境重试假通道），把真根因静默改写。
const NEVER_STARTED_PATTERNS = [
  /never_started/i,
];

export function classifyDevFailure(result, status = 'AI Failed') {
  const errorMsg = extractErrorMsg(result, status);

  // 按优先级匹配
  // env_broken 排第一：必须先于 transient（避免 "Unknown skill: dev" 中的 "skill" 被
  // 后续宽松规则吞掉），且重试无意义不该走 transient/code_error 任何重试分支
  const patternGroups = [
    { patterns: ENV_BROKEN_PATTERNS, class: DEV_FAILURE_CLASS.ENV_BROKEN },
    { patterns: AUTH_PATTERNS, class: DEV_FAILURE_CLASS.AUTH },
    { patterns: RESOURCE_PATTERNS, class: DEV_FAILURE_CLASS.RESOURCE },
    // never_started 先于 transient：防 [watchdog] 宽松规则把真根因吞成环境重试假通道
    { patterns: NEVER_STARTED_PATTERNS, class: DEV_FAILURE_CLASS.NEVER_STARTED },
    { patterns: TRANSIENT_PATTERNS, class: DEV_FAILURE_CLASS.TRANSIENT },
    { patterns: CODE_ERROR_PATTERNS, class: DEV_FAILURE_CLASS.CODE_ERROR },
  ];

  const failureClass = patternGroups.find(group =>
    group.patterns.some(pattern => pattern.test(errorMsg))
  )?.class ?? DEV_FAILURE_CLASS.UNKNOWN;

  return {
    class: failureClass,
    retryable: false,
    previous_failure: { class: failureClass, error_excerpt: errorMsg.slice(0, 300) },
  };
}

function extractErrorMsg(result, status) {
  if (result !== null && typeof result === 'object') {
    return String(result.result || result.error || result.stderr || JSON.stringify(result));
  }
  return String(result || status || '');
}
