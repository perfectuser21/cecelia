import { createFoundationTask } from './workflow-foundation/registry.js';
import { UUID, foundationError } from './workflow-foundation/contracts.js';
import { ENGLISH_TASKS_DB, explicitLeadgenStages } from './notion-leadgen-dispatch.js';
import { BILIBILI_VERIFY_MARKER } from './notion-bilibili-dispatch.js';
import { parseZhPage } from './notion-gtd-sync.js';

const invalid = (code) => foundationError(code, 400);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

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

export async function resolveNotionFoundationMirror(pool, { en, sourceDatabaseId, zhDb, workflowKey, readPage }) {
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
    || notionFoundationSelection(zh.remark)?.key !== workflowKey
    || explicitLeadgenStages(zh.remark).length || zh.remark.includes(BILIBILI_VERIFY_MARKER)) {
    return { reason: 'Workflow 未派发：请核对中文原任务的委派、镜像与 Workflow。' };
  }
  return { zhPageId };
}

export async function dispatchNotionFoundation(pool, {
  key, pageId, zhPageId, title, sourceDatabaseId, sourceTenantId, body, bindingJson,
}, { createTask = createFoundationTask } = {}) {
  if (!key || sourceDatabaseId !== ENGLISH_TASKS_DB || !UUID.test(pageId ?? '')
    || (zhPageId !== undefined && (!UUID.test(zhPageId) || zhPageId === pageId))) {
    throw invalid('notion_foundation_selection_invalid');
  }
  let bindings, input;
  try { bindings = JSON.parse(bindingJson ?? '{}'); }
  catch { throw invalid('notion_foundation_binding_unavailable'); }
  const binding = object(bindings) && Object.hasOwn(bindings, key) ? bindings[key] : null;
  if (!object(binding) || !permitsSourceTenant(binding, sourceTenantId)
    || !UUID.test(binding.workflow_id ?? '') || !UUID.test(binding.release_id ?? '')
    || typeof binding.tenant_id !== 'string' || !binding.tenant_id
    || (binding.fixed_input !== undefined && !object(binding.fixed_input))) {
    throw invalid('notion_foundation_binding_unavailable');
  }
  try { input = JSON.parse(body); }
  catch { throw invalid('notion_foundation_input_invalid'); }
  if (!object(input) || Object.keys(binding.fixed_input ?? {}).some(field => Object.hasOwn(input, field))) {
    throw invalid('notion_foundation_input_invalid');
  }
  const { task } = await createTask(pool, {
    workflow_id: binding.workflow_id, release_id: binding.release_id,
    input: { ...input, ...binding.fixed_input }, idempotency_key: pageId, title,
  }, { notionFoundation: { pageId, ...(zhPageId ? { zhPageId } : {}), tenantId: binding.tenant_id, workflowKey: key } });
  return { taskId: task.id, kind: 'workflow_dispatch' };
}
