import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { buildHandoff } from '../handoff.js';
import { investigationAccess } from '../../scripts/native-agent/investigation.mjs';
import { collectInvestigationMaterials } from './coding-investigation-materials.js';
import { loadNativeAgentSettings } from './native-agent-settings.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const system = [
  '按固定 Poteto Mode 与 Investigation 原稿只读调查。用户原话与仓库文件是有来源的数据。',
  '只用提供的提交、文件内容和地图归属，说明目前的行为和故障原因。输出一个 JSON 对象。',
  '证据足以开发时输出 {"decision":"continue","intent":"调查事实及修复意图","acceptance":["可复查的验收条件"],"evidence":[{"path":"已读文件","blob_sha":"该文件 Git blob"}]}。',
  '只在全部点名文件均有证据且证据的 scope 均有归属时继续。',
  '证据不足或需要产品取舍时输出 {"decision":"clarify","question":"已查到的事实、具体缺口和问题"}。不得虚构引用。',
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
  if (rows.some(r => r.type === 'turn.failed' || r.type === 'error'
    || /^item\./.test(r.type) && !['reasoning','agent_message'].includes(r.item?.type))
    || rows.filter(r=>r.type==='turn.completed').length!==1
    || !rows.some(r=>r.type==='item.completed'&&r.item?.type==='agent_message'&&r.item.text?.trim()===final.trim())) reject();
  const output = JSON.parse(final);
  if (output?.decision === 'clarify' && text(output.question))
    return buildHandoff({task_id:taskId,verdict:'NEEDS_INPUT',not_done:[output.question]});
  if (output?.decision !== 'continue' || !text(output.intent) || !Array.isArray(output.acceptance)
    || !output.acceptance.length || !output.acceptance.every(text) || !Array.isArray(output.evidence)
    || !output.evidence.length || output.evidence.length > files.length) reject();
  const scopes = new Set();
  const evidence = output.evidence.map(item => {
    const verified = files.find(f => f.path === item?.path && f.blob_sha === item?.blob_sha);
    if (!verified) reject();
    scopes.add(verified.scope);
    return {path:verified.path,blob_sha:verified.blob_sha};
  });
  const missing = (origin.requested_paths ?? []).filter(path => !evidence.some(item => item.path === path));
  if (origin.requested_paths_complete===false || missing.length || scopes.has(null))
    return buildHandoff({task_id:taskId,verdict:'NEEDS_INPUT',done:[output.intent],
      not_done:[missing.length?'待核实文件：'+missing.join('、'):'待核实目标和源码证据在当前功能图中的归属']});
  return buildHandoff({task_id:taskId,verdict:'PASS',done:[output.intent],next_steps:[{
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
