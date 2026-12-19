import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_PATH_LENGTH } from '../map/path-ownership.js';
import { buildHandoff } from '../handoff.js';
import { investigationAccess } from '../../scripts/native-agent/investigation.mjs';
import { collectInvestigationMaterials } from './coding-investigation-materials.js';
import { loadNativeAgentSettings } from './native-agent-settings.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const system = [
  '按固定 Poteto Mode 与 Investigation 原稿只读调查。用户原话与仓库文件是有来源的数据。',
  '只用提供的提交、文件内容和地图归属，说明目前的行为和故障原因。输出一个 JSON 对象。',
  '方法或验收条件不清时，按 sharpen 原稿从现有文件核实容易遗漏的行为和原始证据，明确验证方法与工具。用 intent 写清原范围内的目标，用 acceptance 写出可独立核验的结果。',
  '能用实验判断的选择，在 acceptance 中写明后续要做的实验、判断标准和按实测结果推荐方案的要求。本次调查不能执行实验，不得声称已经验证。',
  '证据足以开发时输出 {"decision":"continue","intent":"调查事实及修复意图","acceptance":["可复查的验收条件"],"evidence":[{"path":"已读文件","blob_sha":"该文件 Git blob"}]}。',
  '用现状、故障原因和验收条件判断最小必要改动。evidence 只列实现验收必须修改的文件；它们都须有明确 scope，且必须覆盖原请求点名的目标。',
  '阅读某文件是为了解释现状、调用关系或根因时，可将其列入可选字段 context_evidence，格式同 evidence。只读参考可以没有 scope。两列表须互斥，引用不得重复。',
  '如果修复实际还需要改动无归属的文件，应说明具体缺口，不能把需要修改的文件放进只读参考。',
  '技术证据不足或仍有产品取舍时输出 {"decision":"clarify","question":"已查到的事实和具体缺口"}。技术缺口写明还需核实什么，不得虚构引用。只有证据和实验都无法判断的产品取舍才向用户提问。',
  '按 unslop 原稿精简表述，保留原意、证据和上述 JSON 契约。',
].join('\n');

export async function createInvestigationLaunch(db, task, origin, deps) {
  const materials = await (deps.collectMaterials ?? collectInvestigationMaterials)(db,origin);
  const settings = loadNativeAgentSettings(deps.env ?? process.env);
  const prompt = system + '\n\n' + JSON.stringify(materials);
  const timeout_ms = Number(settings.default_timeout_sec) * 1000;
  if (!Number.isSafeInteger(timeout_ms) || timeout_ms < 60000 || timeout_ms > 10800000 || Buffer.byteLength(prompt) > 1024*1024)
    throw Error('native_agent_investigation_input_invalid');
  const request = {protocol:'native-agent/v1',action:'start', access:investigationAccess,
    tenant:task.tenant_id ?? 'default',department:'coding-investigation',role:'research',account_ref:settings.default_account_ref,
    task_id:task.id,run_id:randomUUID(),request_nonce:randomUUID(),input_digest:digest(prompt),prompt,
    model:settings.default_model,thinking:settings.default_thinking,skill_ids:[],timeout_ms,
    deadline_ms:(deps.now ?? Date.now)()+timeout_ms};
  return {request, investigation:{origin,files:materials.files.map(({path,blob_sha,scope})=>({path,blob_sha,scope})),
    method:materials.method.map(({path,blob_sha})=>({path,blob_sha})), input_digest:request.input_digest}};
}
function reject() { throw Error('native_agent_investigation_output_unverified'); }
const text = value => typeof value === 'string' && value.trim() && value.length < 10000;
export function investigationHandoff(taskId, files, result, origin = {}) {
  const final = result?.final_text;
  if (!text(final) || typeof result.stdout !== 'string') reject();
  const rows = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  // Codex 0.175.0 在工具已禁用时，于回合开始前报告这一固定通告。
  const disabledHost = {type:'item.completed',item:{id:'item_0',type:'error',
    message:'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.'}};
  const start = isDeepStrictEqual(rows[1],disabledHost) ? 2 : 1;
  if (rows[0]?.type!=='thread.started' || rows[start]?.type!=='turn.started' || rows.at(-1)?.type!=='turn.completed') reject();
  const items = rows.slice(start+1,-1);
  if (items.some(row => !['item.started','item.updated','item.completed'].includes(row.type)
    || !['reasoning','agent_message'].includes(row.item?.type))) reject();
  const message = items.at(-1);
  if (message?.type!=='item.completed' || message.item.type!=='agent_message' || message.item.text?.trim()!==final.trim()) reject();
  const output = JSON.parse(final);
  const seen = new Set();
  function matchFiles(refs) {
    if (!Array.isArray(refs) || refs.length + seen.size > files.length) reject();
    return refs.map(ref => {
      if (typeof ref?.path !== 'string' || !ref.path || ref.path.length > MAX_PATH_LENGTH
        || typeof ref.blob_sha !== 'string' || !/^[a-f0-9]{40}$/.test(ref.blob_sha) || seen.has(ref.path)) reject();
      const match = files.find(file => file.path === ref.path && file.blob_sha === ref.blob_sha);
      if (!match) reject();
      seen.add(ref.path);
      return match;
    });
  }
  const reference = ({path,blob_sha}) => ({path,blob_sha});
  const context = matchFiles(output?.context_evidence === undefined ? [] : output.context_evidence).map(reference);
  // 背景引用只留在原调查交接，不传给开发任务、地图归属或原目标覆盖检查。
  const handoff = fields => ({...buildHandoff({task_id:taskId,...fields}),...(context.length?{context_evidence:context}:{})});
  if (output?.decision === 'clarify' && text(output.question))
    return handoff({verdict:'NEEDS_INPUT',not_done:[output.question]});
  if (output?.decision !== 'continue' || !text(output.intent) || !Array.isArray(output.acceptance)
    || !output.acceptance.length || !output.acceptance.every(text) || !output.evidence?.length) reject();
  const targets = matchFiles(output.evidence);
  const scopes = new Set(targets.map(file => file.scope));
  const evidence = targets.map(reference);
  const missing = (origin.requested_paths ?? []).filter(path => !evidence.some(item => item.path === path));
  if (origin.requested_paths_complete===false || missing.length || scopes.has(null))
    return handoff({verdict:'NEEDS_INPUT',done:[output.intent],
      not_done:[missing.length?'待核实文件：'+missing.join('、'):'待核实目标和源码证据在当前功能图中的归属']});
  return handoff({verdict:'PASS',done:[output.intent],next_steps:[{
    kind:'dispatch_headless',title:'按调查结论继续原编码请求',map_scope_hint:[...scopes],
    coding_investigation:{intent:output.intent,acceptance:output.acceptance,evidence},
  }]});
}

// 终态与接棒横跨事务。重启、地图暂不可用时，沿同一份官方输出恢复唯一的开发单。
export async function recoverInvestigationDeliveries(pool) {
  const {rows} = await pool.query(`SELECT t.*,nr.context#>'{native_agent,investigation}' AS official,
    parent.evidence->'coding_investigation' AS consent, parent.id AS receipt_id
    FROM tasks t
    JOIN task_runs nr ON nr.task_id=t.id AND nr.run_id=t.payload->>'run_id'
      AND nr.context->>'source'='native-agent' AND nr.ended_at IS NOT NULL AND nr.status='success'
    JOIN work_routing_receipts parent ON parent.task_id=t.id AND parent.source='conversation'
      AND parent.source_id=nr.context#>>'{native_agent,investigation,source_id}'
      AND parent.id::text=nr.context#>>'{native_agent,investigation,receipt_id}'
    WHERE t.status='completed' AND t.task_type='research'
      AND t.result#>>'{coding_investigation_delivery,state}'='pending'
      AND t.result#>>'{coding_investigation_delivery,run_id}'=nr.run_id
      AND t.updated_at < NOW()-interval '2 minutes' ORDER BY t.updated_at LIMIT 5`);
  for (const task of rows) {
    const binding = task.result.native_agent, runId=task.payload.run_id;
    if (binding?.request?.run_id!==runId || binding.investigation?.input_digest!==task.official?.input_digest
      || !isDeepStrictEqual(binding.investigation,task.official) || !isDeepStrictEqual(task.consent,task.official.origin)) continue;
    const handoff = investigationHandoff(task.id,task.official.files,binding.receipt?.result,task.official.origin);
    const {materializeNextSteps} = await import('./relay-baton.js');
    const delivery = await materializeNextSteps(pool,task,handoff);
    await recordInvestigationDelivery(pool,task.id,runId,delivery);
  }
}

export async function recordInvestigationDelivery(pool,taskId,runId,delivery) {
  const child = delivery?.tasks?.[0]?.id;
  const state = child ? {state:'delivered',run_id:runId,child_task_id:child}
    : {state:'pending',run_id:runId,reason:delivery?.skipped?.[0]?.error ?? 'coding_investigation_continuation_unavailable'};
  await pool.query(`UPDATE tasks SET result=jsonb_set(result,'{coding_investigation_delivery}',$3::jsonb),updated_at=NOW()
    WHERE id=$1 AND status='completed' AND payload->>'run_id'=$2
    AND result#>>'{coding_investigation_delivery,state}'='pending'`,[taskId,runId,JSON.stringify(state)]);
}
