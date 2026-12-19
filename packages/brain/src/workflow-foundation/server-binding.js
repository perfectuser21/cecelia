import { UUID, foundationError } from './contracts.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function permitsSourceTenant(binding, tenantId) {
  if (typeof tenantId !== 'string' || !tenantId) return false;
  if (!Object.hasOwn(binding, 'source_tenant_ids')) return binding.source_tenant_id === tenantId;
  const allowed = binding.source_tenant_ids;
  return !Object.hasOwn(binding, 'source_tenant_id')
    && Array.isArray(allowed)
    && allowed.every(id => typeof id === 'string' && id)
    && allowed.includes(tenantId);
}

export function readFoundationBinding(bindingJson, key, sourceTenant, source) {
  let bindings;
  try { bindings = JSON.parse(bindingJson ?? '{}'); }
  catch { throw foundationError(source + '_binding_unavailable', 400); }
  const binding = object(bindings) && Object.hasOwn(bindings, key) ? bindings[key] : null;
  if (!object(binding) || !permitsSourceTenant(binding, sourceTenant)
    || !UUID.test(binding.workflow_id ?? '') || !UUID.test(binding.release_id ?? '')
    || typeof binding.tenant_id !== 'string' || !binding.tenant_id
    || (binding.fixed_input !== undefined && !object(binding.fixed_input))) {
    throw foundationError(source + '_binding_unavailable', 400);
  }
  return binding;
}

export function boundFoundationInput(input, binding, source) {
  if (!object(input) || Object.keys(binding.fixed_input ?? {}).some(key => Object.hasOwn(input, key))) {
    throw foundationError(source + '_input_invalid', 400);
  }
  return { ...input, ...binding.fixed_input };
}
