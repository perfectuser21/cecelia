import { isDeepStrictEqual } from 'node:util';
import { headedTask } from './shipping-evidence.js';
import { createRequire } from 'node:module';

const { current, previous } = createRequire(import.meta.url)('./pstack-releases.json');
export const currentRelease = current;

export function pinnedRelease(revision) {
  if (current.revision === revision) return current;
  return previous.find(item => item.revision === revision);
}

export function isPotetoPlaybook(name) {
  return name === 'figure-it-out' || (typeof name === 'string' && Object.hasOwn(current.playbooks, name));
}

const repositories = ['cecelia','zenithjoy-workspace','zenithjoy-skills'];
const priorDelivery = [
  'ship_candidate','ship_terminal','coding_pathway_verification','coding_pathway_stage_verification',
  'qa_stage_seal','independent_e2e','coding_pathway_qa_failure','workspace_protected_delivery_failure',
];
const text = value => typeof value === 'string' && Boolean(value.trim());
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

export function ordinaryHeadedTask(task) {
  const {payload, result} = task;
  return headedTask(task) && repositories.includes(payload.repo)
    && (payload.director_request == null || payload.director_request === false) && payload.director_read_policy == null
    && (payload.registered_coding == null || payload.registered_coding === false)
    && !payload.map_scope?.includes?.('toonflow_managed_coding')
    && !priorDelivery.some(key => Object.hasOwn(result ?? {}, key));
}

// 独立核验与实跑记录留在原单。GitHub 的分支和实际合并状态由完成入口读取。
export function nativeDelivery(task, selection) {
  const {payload, result} = task;
  if (!ordinaryHeadedTask(task) || !result || !['in_progress','completed'].includes(task.status)) return null;
  const {actor, head_sha, facts, evidence, pr_url} = result;
  const repo = 'perfectuser21/' + payload.repo;
  const prefix = `https://github.com/${repo}/pull/`;
  if (!text(actor) || (actor !== task.claimed_by && !(task.status === 'completed' && task.claimed_by == null))
    || (Object.hasOwn(result,'coding_pathway_selection') && selection?.actor !== actor)
    || (payload.base_repo != null && payload.base_repo !== repo)
    || (task.pr_url != null && task.pr_url !== pr_url)
    || !text(pr_url) || !pr_url.startsWith(prefix) || !/^[1-9][0-9]*$/.test(pr_url.slice(prefix.length))
    || !sha(head_sha) || !sha(payload.base_sha) || head_sha === payload.base_sha
    || !Array.isArray(facts) || !facts.length || !facts.every(text) || !Array.isArray(evidence)) return null;

  const reports = evidence.filter(item => text(item?.verifier) && item.verifier.trim() !== actor.trim()
    && item.head_sha === head_sha && sha(item.base_sha) && item.base_sha !== head_sha
    && text(item.path) && text(item.command) && ['PASS','PASS+NOTES'].includes(item.result));
  if (!reports.length) return null;
  const bases = new Map(reports.map(item => [item.base_sha, item]));
  let report = reports[0];
  if (bases.size > 1 && payload.delivery_scope !== 'pr_only') {
    // 同一 HEAD 可跨主线刷新。只有成对的实跑证据才能确定基线。
    const paired = new Set(ownerReadbacks(result).map(item => item.base_sha).filter(base => bases.has(base)));
    if (paired.size === 1) report = bases.get([...paired][0]);
    else if (task.status !== 'completed') return null;
  }
  return {actor, repo, pr_url, head_sha, verifier:report.verifier, base:report.base_sha};
}

function ownerReadbacks({actor, head_sha, evidence}) {
  const reports = new Map();
  const owners = [];
  for (const item of evidence) {
    if (item?.head_sha !== head_sha || !text(item.command) || !text(item.path) || !text(item.verifier)) continue;
    if (item.verifier.trim() !== actor.trim()) {
      if (!reports.has(item.base_sha)) reports.set(item.base_sha, new Set());
      reports.get(item.base_sha).add(item.path.trim());
    } else if (item.verifier === actor && item.result === 'PASS') owners.push(item);
  }
  return owners.filter(item => !reports.get(item.base_sha)?.has(item.path.trim()));
}

// 交接仍须能读到失败证据。只有结单时，才判断当前交付是否还有未决项。
const unresolved = value => value != null && !(text(value) && ['PASS','PASS+NOTES'].includes(value.trim().toUpperCase()));

export function nativeCompletionError(result, delivery) {
  const incomplete = [result, result?.handoff].some(record =>
    unresolved(record?.verdict) || (Array.isArray(record?.not_done) && record.not_done.some(text)));
  const unresolvedRun = delivery && result.evidence.some(item =>
    item?.head_sha === delivery.head_sha && (item.base_sha == null || item.base_sha === delivery.base)
    && unresolved(item.result));
  if (incomplete || unresolvedRun)
    return {code:'NATIVE_DELIVERY_INCOMPLETE', error:'原单仍有未决或失败项，请原执行者在原单继续修复和实跑复验，更新当前证据、结论和交接后再完成'};
  return null;
}

function completionError(task, delivery) {
  const pending = nativeCompletionError(task.result, delivery);
  if (pending || !delivery || task.status === 'completed' || task.payload.delivery_scope === 'pr_only') return pending;

  // 以独验实际基线为准。同步主线后，它可能已经不同于建单时的基线。
  const missingResult = task.result.evidence.some(item => item?.head_sha === delivery.head_sha
    && (item.base_sha == null || item.base_sha === delivery.base) && item.result == null);
  if (missingResult) return {code:'NATIVE_DELIVERY_INCOMPLETE', error:'原单同版实跑记录缺少结果，请在原单复验补齐'};
  if (ownerReadbacks(task.result).some(item => item.base_sha === delivery.base)) return null;
  return {
    code:'NATIVE_DELIVERY_INCOMPLETE',
    error:'原执行者须在原单实跑并读回约定交付结果，在 result.evidence 补充同一候选和基线的 PASS 记录，verifier 使用原 actor，保留命令和独立报告以外的原件路径',
  };
}

export function assessNativeCompletion(task, delivery) {
  return completionError(task, delivery) ?? delivery ?? {
    code:'NATIVE_DELIVERY_EVIDENCE_REQUIRED',
    error:'请先在原单 result 中核对 actor、facts、pr_url、head_sha，并在 result.evidence 记录同一候选的独立实跑证据',
  };
}

export function nativeMutationError(task, patch, status, readDelivery) {
  if (!ordinaryHeadedTask(task)) return null;
  if (status === 'completed' && task.status !== status) {
    const assessment = assessNativeCompletion(task, readDelivery(task));
    if (assessment.code) return assessment;
  }
  if (!patch) return null;
  const changed = key => Object.hasOwn(patch,key) && !isDeepStrictEqual(task.result?.[key],patch[key]);
  if (status === 'completed' || task.status === 'completed') {
    if (['actor','facts','evidence','head_sha','pr_url',...priorDelivery].some(changed))
      return {code:'CODING_PATHWAY_COMPLETION_RESULT_IMMUTABLE',error:'完成时不可替换原单的执行者或验证记录'};
    return nativeCompletionError(patch);
  }
  if (changed('actor') && (!text(task.claimed_by) || patch.actor !== task.claimed_by))
    return {code:'CODING_PATHWAY_ACTOR_MISMATCH',error:'原单记录须与原执行者一致'};
  return null;
}
