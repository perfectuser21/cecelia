import { createFoundationTask } from './workflow-foundation/registry.js';
import { UUID, foundationError } from './workflow-foundation/contracts.js';
import { ENGLISH_TASKS_DB } from './notion-leadgen-dispatch.js';

const invalid = (code) => foundationError(code, 400);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function notionFoundationSelection(description) {
  const fragments = description.match(/\[workflow:/gi);
  if (!fragments) return null;
  return {
    key: fragments.length === 1
      ? description.match(/\[workflow:([a-zA-Z0-9._-]{1,100})\]/)?.[1] ?? null
      : null,
  };
}

export async function dispatchNotionFoundation(pool, {
  key, pageId, title, sourceDatabaseId, sourceTenantId, body, bindingJson,
}, { createTask = createFoundationTask } = {}) {
  if (!key || sourceDatabaseId !== ENGLISH_TASKS_DB || !UUID.test(pageId ?? '')) {
    throw invalid('notion_foundation_selection_invalid');
  }
  let bindings, input;
  try { bindings = JSON.parse(bindingJson ?? '{}'); }
  catch { throw invalid('notion_foundation_binding_unavailable'); }
  const binding = object(bindings) && Object.hasOwn(bindings, key) ? bindings[key] : null;
  if (!object(binding) || binding.source_tenant_id !== sourceTenantId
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
  }, { notionFoundation: { pageId, tenantId: binding.tenant_id, workflowKey: key } });
  return { taskId: task.id, kind: 'workflow_dispatch' };
}
