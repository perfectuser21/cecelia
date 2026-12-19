import { UUID, onlyKeys, requireFoundation } from './contracts.js';
import { createFoundationTask } from './registry.js';
import { boundFoundationInput, readFoundationBinding } from './server-binding.js';

export async function createOperatorFoundationTask(pool, request, services = {}) {
  onlyKeys(request, ['workflow_key', 'idempotency_key', 'input', 'title', 'expected_release_id']);
  const { workflow_key: workflowKey, idempotency_key, title } = request;
  requireFoundation(typeof workflowKey === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(workflowKey),
    'operator_foundation_selection_invalid', 400);
  const env = services.env ?? process.env;
  const sourceTenantId = env.FOUNDATION_OPERATOR_SOURCE_TENANT_ID;
  const binding = readFoundationBinding(env.FOUNDATION_OPERATOR_BINDINGS, workflowKey,
    sourceTenantId, 'operator_foundation');
  requireFoundation(binding.tenant_id.trim().length > 0, 'operator_foundation_binding_unavailable', 400);
  if (request.expected_release_id !== undefined) {
    requireFoundation(UUID.test(request.expected_release_id), 'operator_foundation_expected_release_invalid', 400);
    requireFoundation(binding.release_id === request.expected_release_id, 'operator_foundation_release_mismatch');
  }
  const input = boundFoundationInput(request.input, binding, 'operator_foundation');
  requireFoundation(!Object.hasOwn(request.input, 'binding_key'), 'operator_foundation_input_invalid', 400);
  return createFoundationTask(pool, {
    workflow_id: binding.workflow_id, release_id: binding.release_id, input, idempotency_key,
    ...(title === undefined ? {} : {title}),
  }, {...services, operatorFoundation: {workflowKey, sourceTenantId, tenantId: binding.tenant_id}});
}
