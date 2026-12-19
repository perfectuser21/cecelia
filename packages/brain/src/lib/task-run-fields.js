const RUN_STATUS_MAP = Object.freeze({
  running: 'running',
  completed: 'success',
  completed_no_pr: 'success',
  succeeded: 'success',
  success: 'success',
  failed: 'failed',
  quota_exhausted: 'failed',
  timeout: 'timeout',
  cancelled: 'cancelled',
  canceled: 'cancelled',
});
/**
 * 回调/执行状态 → task_runs 状态枚举。未知状态抛错（禁止静默落入非法枚举）。
 * @param {string} status
 * @returns {'running'|'success'|'failed'|'timeout'|'cancelled'}
 */
export function normalizeRunStatus(status) {
  const key = typeof status === 'string' ? status.trim() : '';
  const hit = Object.prototype.hasOwnProperty.call(RUN_STATUS_MAP, key) ? RUN_STATUS_MAP[key] : undefined;
  if (!hit) throw new Error(`unknown run status: ${JSON.stringify(status)}`);
  return hit;
}

/**
 * 执行路径必经留痕：source 必填（缺失 = 留痕不可归因，无法定位裸跑来源），剔除 undefined 字段。
 * @param {{source: string, [k: string]: any}} input
 */
export function buildRunContext(input = {}) {
  const { source, ...rest } = input || {};
  if (typeof source !== 'string' || source.trim() === '') {
    throw new Error('run context requires non-empty source');
  }
  const ctx = { source: source.trim() };
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) ctx[k] = v;
  }
  return ctx;
}

/**
 * exit code + 产物引用 → result jsonb 片段。产物只存引用（路径/URL/ID），不落大 blob。
 * @returns {{exit_code: number|null, artifacts: any[]}}
 */
export function buildRunResult({ exitCode, artifacts } = {}) {
  const code = exitCode === undefined || exitCode === null || exitCode === '' ? null : Number(exitCode);
  let refs = [];
  if (Array.isArray(artifacts)) refs = artifacts.filter((a) => a !== undefined && a !== null);
  else if (artifacts !== undefined && artifacts !== null) refs = [artifacts];
  return { exit_code: Number.isFinite(code) ? code : null, artifacts: refs };
}

const RECEIPT_SCALAR_KEYS = Object.freeze(['stage', 'stage_status']);
const RECEIPT_REF_KEYS = Object.freeze(['ref', 'url', 'path', 'name', 'key', 'observed', 'probed_at', 'error']);

/** 引用形态：字符串（路径/URL/名字）原样；对象只留引用键；其余（数字/大 blob）丢弃。 */
function toReference(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const ref = {};
  for (const k of RECEIPT_REF_KEYS) {
    if (item[k] === undefined || item[k] === null) continue;
    ref[k] = typeof item[k] === 'string' ? item[k] : String(item[k]);
  }
  return Object.keys(ref).length ? ref : null;
}

/**
 * 回执 result → 账本字段（纯函数）：只取存在的 stage / stage_status / metrics / evidence / probes；
 * evidence / probes 只留引用形态，不落大 blob。无命中返回 {}。
 * @param {any} result
 * @returns {{stage?: string, stage_status?: string, metrics?: object, evidence?: any[], probes?: any[]}}
 */
export function extractStageReceipt(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {};
  const out = {};
  for (const k of RECEIPT_SCALAR_KEYS) {
    if (result[k] !== undefined && result[k] !== null) out[k] = String(result[k]);
  }
  if (result.metrics && typeof result.metrics === 'object' && !Array.isArray(result.metrics)) out.metrics = result.metrics;
  for (const k of ['evidence', 'probes']) {
    if (result[k] === undefined || result[k] === null) continue;
    const refs = [].concat(result[k]).map(toReference).filter((r) => r !== null);
    if (refs.length) out[k] = refs;
  }
  return out;
}

/**
 * 裸跑检测（纯集合差）：被派发但没有任何 run 记录的 task_id，去重。
 * @param {string[]} dispatchedTaskIds
 * @param {string[]} runTaskIds
 * @returns {string[]}
 */
export function detectBareRuns(dispatchedTaskIds = [], runTaskIds = []) {
  const withRun = new Set(runTaskIds);
  const bare = new Set();
  for (const id of dispatchedTaskIds) {
    if (!withRun.has(id)) bare.add(id);
  }
  return [...bare];
}
