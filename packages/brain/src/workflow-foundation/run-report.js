// Worker 写入 DBOS 前和 Brain 落账前共用。只接受与本轮绑定的短文本，不透传日志或原件。
const categories = new Set(['platform','agent','workflow','skill','infrastructure','provider','data','unknown']);
const fields = (value, keys) => value != null && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));

function safeText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return false;
  const text = value.normalize('NFKC').replace(/(\p{Script=Han})\/(?=\p{Script=Han})/gu,'$1、');
  return !/[\p{Cc}\p{Cf}\p{Cs}]|:\/\/|@|(?:^|[\s:=\u4e00-\u9fff])[/~\\]|[a-z]:\\/iu.test(text)
    && !/\d{10}/.test(text.replace(/[() .-]/g,''))
    && !/\d{7}|[a-z0-9_+/-]{30}|(?:\d{1,3}\.){3}\d{1,3}/i.test(text)
    && !/\b(?:bearer|basic)\s|(?:token|passw(?:or)?d|secret|authorization|cookie|api[_ -]?key|密码|密钥|令牌|手机号|账号)\s*["']?\s*[:=]|private key|\b(?:sk-|gh[pousr]_)/i.test(text);
}

export function normalizeRunReview(raw, job) {
  const contract = job?.run?.contract ?? job?.contract;
  if (!fields(raw,['task_id','run_id','goal_met','issues','suggestion'])
      || !job?.task_id || !job.run_id || raw.task_id !== job.task_id || raw.run_id !== job.run_id
      || !Array.isArray(contract?.activities) || ![true,false,null].includes(raw.goal_met)
      || !Array.isArray(raw.issues) || raw.issues.length > 8 || !safeText(raw.suggestion,480)) return null;
  const keys = new Set(contract.activities.map(activity => activity.key));
  const issues = [];
  for (const issue of raw.issues) {
    if (!fields(issue,['activity_id','category','recovered','lesson'])
        || (issue.activity_id !== null && !keys.has(issue.activity_id))
        || !categories.has(issue.category) || typeof issue.recovered !== 'boolean'
        || !safeText(issue.lesson,240)) return null;
    issues.push({...issue,lesson:issue.lesson.trim()});
  }
  return {...raw,issues,suggestion:raw.suggestion.trim()};
}

// 费率只从 Brain 服务端显式传入。缓存包含在输入中，只计算一次。
// 任一会话丢失、单价不明或用量不全都不把局部估算当成全单成本。
function estimateCost(rateConfig, sessions, proof, delivered, events) {
  if (!rateConfig || !sessions?.length || proof.sessions?.length !== sessions.length) return null;
  const seen = new Set(sessions.map(row => row.activity_id));
  if (!seen.has(null) || !delivered || delivered.some(key => !seen.has(key))) return null;
  if (Array.isArray(events) && events.some(e => e?.source === 'native_agent' && !seen.has(e.id))) return null;
  let rates;
  try { rates = JSON.parse(rateConfig); } catch { return null; }
  if (typeof rates?.version !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(rates.version)
      || typeof rates.currency !== 'string' || !/^[A-Z]{3}$/.test(rates.currency) || !rates.models) return null;
  let total = 0;
  for (const {model,tokens_in,tokens_out,cached_tokens} of sessions) {
    if (!model || !Object.hasOwn(rates.models,model)
        || ![tokens_in,tokens_out,cached_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
        || cached_tokens > tokens_in) return null;
    const {input_per_million, cached_input_per_million, output_per_million} = rates.models[model] ?? {};
    if (![input_per_million,cached_input_per_million,output_per_million].every(n => Number.isFinite(n) && n >= 0)) return null;
    total += (tokens_in-cached_tokens)*input_per_million + cached_tokens*cached_input_per_million
      + tokens_out*output_per_million;
  }
  return Number.isFinite(total) ? {amount:total/1e6,currency:rates.currency,rate_version:rates.version} : null;
}

export function buildRunReport(job, proof, workflowKey, {sessions,rateConfig,events} = {}) {
  const {workflow_id,workflow_definition_version_id,release_id} = job.definition;
  const {contract,definition_sha256 = null,runtime_revision = null} = job.run ?? {};
  const deliveries = proof.result?.workflow_result?.deliveries;
  const delivered_keys = Array.isArray(deliveries) ? deliveries.map(d => d.activity_key) : proof.verifiedActivityKeys ?? null;
  return {
    schema_version:1, task_id:job.task_id, run_id:job.run_id,
    workflow_id, workflow_key:workflowKey ?? contract?.workflow ?? null, workflow_definition_version_id, release_id,
    definition_sha256, runtime_revision, status:proof.status,
    ...(!job.run ? {launch_state:'not_started',reason_code:proof.reason_code} : {}),
    activity_keys:contract?.activities.map(activity => activity.key) ?? null,
    delivered_keys,
    review:normalizeRunReview(proof.review,job),
    cost:estimateCost(rateConfig,sessions,proof,delivered_keys,events),
  };
}
