import {bindNotionExecution} from './workflow-foundation/notion-execution.js';
import { createFoundationTask } from './workflow-foundation/registry.js';
import { notionScopes, scopedFoundationBinding } from './workflow-foundation/notion-scope.js';
import { UUID, foundationError } from './workflow-foundation/contracts.js';
import { ENGLISH_TASKS_DB, explicitLeadgenStages } from './notion-leadgen-dispatch.js';
import { BILIBILI_VERIFY_MARKER } from './notion-bilibili-dispatch.js';
import { readNotionPhoneSelection } from './lib/notion-phone-selection.js';
import { parseZhPage } from './notion-gtd-sync.js';

const invalid = (code) => foundationError(code, 400);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const hostResourceFields = [
  'resources','managed_binding','managed_binding_key','managed_resource_assignment','managed_resource_source',
  'device_binding','device_name','adb_serial','adb_port','account','company_id','tenant_id','machine_id',
  'host','profile','source_sha256','authorization','authorization_intent','authorization_asset',
];

function permitsSourceTenant(binding, tenantId) {
  if (typeof tenantId !== 'string' || !tenantId) return false;
  if (!Object.hasOwn(binding, 'source_tenant_ids')) return binding.source_tenant_id === tenantId;
  const allowed = binding.source_tenant_ids;
  return !Object.hasOwn(binding, 'source_tenant_id')
    && Array.isArray(allowed)
    && allowed.every(id => typeof id === 'string' && id)
    && allowed.includes(tenantId);
}

export function notionFoundationSelection(description) {
  const fragments = description.match(/\[workflow:/gi);
  if (!fragments) return null;
  return {
    key: fragments.length === 1
      ? description.match(/\[workflow:([a-zA-Z0-9._-]{1,100})\]/)?.[1] ?? null
      : null,
  };
}

export async function selectedDirectoryWorkflow(pool, zh) {
  const ids = zh.agentWorkflowIds;
  if (!ids.length && !zh.hasMoreAgentWorkflows) return null;
  if (ids.length !== 1 || zh.hasMoreAgentWorkflows || !UUID.test(ids[0])) {
    return { reason: 'Workflow 未派发：请只选一个正式目录中的 Workflow。' };
  }
  const { rows } = await pool.query(`SELECT w.key FROM projection_links l JOIN workflows w ON w.id=l.entity_id
    WHERE l.target='notion-directory' AND l.entity_type='workflows'
    AND replace(lower(l.external_id),'-','')=replace(lower($1),'-','')`, [ids[0]]);
  if (rows.length !== 1) return { reason: 'Workflow 未派发：所选页面没有正式 Workflow 登记。请清除该选择，并在备注填入 [workflow:正式键]。' };
  return { key: rows[0].key };
}

export async function resolveNotionFoundationMirror(pool, { en, sourceDatabaseId, zhDb, workflowKey, readPage, resolveRelation, intake }) {
  if (!en.zhId32) return {};
  const markers = en.description.match(/\[zh:[0-9a-f]{32}\]/g);
  if (markers?.length !== 1 || sourceDatabaseId !== ENGLISH_TASKS_DB) {
    return { reason: 'Workflow 未派发：未找到唯一的中文原任务。' };
  }
  const zhPageId = en.zhId32.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  if (!UUID.test(zhPageId)) return { reason: 'Workflow 未派发：中文原任务编号无效。' };
  const source = await readPage(zhPageId);
  if (source?.id !== zhPageId || source.parent?.type !== 'database_id' || source.parent.database_id !== zhDb
    || source.archived || source.in_trash) {
    return { reason: 'Workflow 未派发：中文原任务不在本任务库。' };
  }
  const zh = parseZhPage(source);
  if (zh.archived) return { reason: 'Workflow 未派发：中文原任务已归档。' };

  // 中文同步先写英文页，再补原页链接。在这个间隙不创建任务。
  const expectedLink = `en:${en.id32}`;
  if (!zh.taskNo && zh.status === '委派') return { awaitingLink: true };
  const marker = notionFoundationSelection(zh.remark);
  const selected = resolveRelation ? await selectedDirectoryWorkflow(pool, zh) : null;
  if (selected?.reason) return selected;
  if (intake && zh.status === '收集' && zh.taskNo === expectedLink && zh.remark.includes('[intake-draft:')) {
    return { awaitingLink: true };
  }
  let intakeKey;
  if (intake) {
    try {
      intakeKey = intake(zh, marker, selected, source.created_time);
    } catch {
      return { reason: 'Workflow 未派发：描述须唯一匹配本企业已登记的流程，请核对标题与参数。' };
    }
    if (workflowKey && workflowKey !== intakeKey) return { reason: 'Workflow 未派发：中英文任务流程不一致。' };
    workflowKey = intakeKey;
  }
  if (zh.taskNo.startsWith('brain:') || zh.status !== '委派') {
    const { rows } = await pool.query(
      `SELECT id FROM tasks WHERE payload->>'source' = 'notion_foundation'
        AND payload->>'notion_page_id' = $1 AND payload->>'notion_zh_page_id' = $2
        AND payload->>'workflow_key' = $3 LIMIT 1`, [en.id, zhPageId, workflowKey],
    );
    const taskId = rows[0]?.id;
    if (taskId && (zh.taskNo === expectedLink || zh.taskNo === `brain:${taskId}`)) return { existingTaskId: taskId };
  }
  if (zh.status !== '委派' || zh.taskNo !== expectedLink
    || (selected && selected.key !== workflowKey) || (marker ? marker.key !== workflowKey : !intake && selected?.key !== workflowKey)
    || explicitLeadgenStages(zh.remark).length || zh.remark.includes(BILIBILI_VERIFY_MARKER)) {
    return { reason: 'Workflow 未派发：请核对中文原任务的委派、镜像与 Workflow。' };
  }
  const phone = resolveRelation ? await readNotionPhoneSelection(zh, readPage) : null;
  if (phone?.error) return { reason: phone.error };
  return { zhPageId, modeProperty: source.properties?.['执行方式'], ...(phone ? { phone } : {}) };
}

export async function dispatchNotionFoundation(pool, {
  key, pageId, zhPageId, title, sourceDatabaseId, originDatabaseId, sourceTenantId, body, bindingJson, scopesJson, phone, modeProperty,
}, { createTask = createFoundationTask, expectedWorkflow } = {}) {
  if (!key || sourceDatabaseId !== ENGLISH_TASKS_DB || !UUID.test(pageId ?? '')
    || (zhPageId !== undefined && (!UUID.test(zhPageId) || zhPageId === pageId))) {
    throw invalid('notion_foundation_selection_invalid');
  }
  let bindings, input;
  try { bindings = JSON.parse(bindingJson ?? '{}'); }
  catch { throw invalid('notion_foundation_binding_unavailable'); }
  const scopes = notionScopes(scopesJson, originDatabaseId ?? sourceDatabaseId, sourceTenantId);
  const legacy = object(bindings) && Object.hasOwn(bindings, key) ? bindings[key] : undefined;
  if (legacy !== undefined && (!object(legacy) || !permitsSourceTenant(legacy, sourceTenantId)
    || !UUID.test(legacy.workflow_id ?? '') || !UUID.test(legacy.release_id ?? '')
    || !(typeof legacy.tenant_id === 'string' && legacy.tenant_id.length) || (legacy.fixed_input !== undefined && !object(legacy.fixed_input)))) {
    throw invalid('notion_foundation_binding_unavailable');
  }
  let binding = legacy;
  const current = scopes.length
    ? await scopedFoundationBinding(pool, key, scopes, phone, Boolean(legacy && !phone)) : null;
  if (expectedWorkflow && (!current || ['workflow_id', 'release_id', 'tenant_id'].some(k =>
    !expectedWorkflow[k] || current[k] !== expectedWorkflow[k]))) throw invalid('notion_foundation_binding_unavailable');
  if (current) {
    if (legacy && (legacy.workflow_id !== current.workflow_id || legacy.tenant_id !== current.tenant_id)) {
      throw invalid('notion_foundation_binding_unavailable');
    }
    if (legacy && Object.entries(legacy.fixed_input ?? {}).some(([field, value]) =>
      Object.hasOwn(current.fixed_input, field) && current.fixed_input[field] !== value)) {
      throw invalid('notion_foundation_binding_unavailable');
    }
    binding = { ...current, fixed_input: { ...current.fixed_input, ...legacy?.fixed_input },
      reserved_fields: [...current.reserved_fields, ...Object.keys(legacy?.fixed_input ?? {})] };
  }
  if (!binding || (phone && !binding.native_scope)) throw invalid('notion_foundation_binding_unavailable');
  if (expectedWorkflow?.binding_key !== undefined) {
    const key = expectedWorkflow.binding_key;
    if (typeof key !== 'string' || !key.trim() ||
      (Object.hasOwn(binding.fixed_input, 'binding_key') && binding.fixed_input.binding_key !== key)) {
      throw invalid('notion_foundation_binding_unavailable');
    }
    binding.fixed_input.binding_key = key;
  }
  const routing = current ? {
    nativeScope: current.native_scope, ...bindNotionExecution(modeProperty,current.native_scope.environment),
  } : {};
  if (!current && modeProperty !== undefined && modeProperty?.select !== null) throw invalid('notion_execution_mode_invalid');
  try { input = JSON.parse(body); }
  catch { throw invalid('notion_foundation_input_invalid'); }
  if (!object(input) || ['execution_mode','resolved_auth_mode','codex_auth','codex_auth_profiles','codex_home','CODEX_HOME'].some(k => Object.hasOwn(input,k))
    || (binding.fixed_input?.binding_key && hostResourceFields.some(field => Object.hasOwn(input,field))) || (binding.reserved_fields ?? Object.keys(binding.fixed_input ?? {})).some(field => Object.hasOwn(input, field))) {
    throw invalid('notion_foundation_input_invalid');
  }
  const { task } = await createTask(pool, {
    workflow_id: binding.workflow_id, release_id: binding.release_id,
    input: { ...input, ...binding.fixed_input }, idempotency_key: pageId, title,
  }, { notionFoundation: { pageId, ...(zhPageId ? { zhPageId } : {}), tenantId: binding.tenant_id, workflowKey: key,
    ...(binding.fixed_input?.binding_key ? { managedBindingKey: binding.fixed_input.binding_key } : {}),
    ...routing } });
  // 重投时只返回原单保存的选择。旧任务没有这份记录，不补猜。
  if (current && task.payload?.resolved_auth_mode) {
    const { execution_mode, resolved_auth_mode } = task.payload;
    return { taskId: task.id, kind: 'workflow_dispatch', execution_mode, resolved_auth_mode };
  }
  return { taskId: task.id, kind: 'workflow_dispatch' };
}
