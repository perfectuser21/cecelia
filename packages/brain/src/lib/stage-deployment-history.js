import { isDeepStrictEqual } from 'node:util';
import { loadDeploymentRetentionRuntime } from './deploy-retention-runtime.js';

function successful(entry, sha) {
  return entry?.git_sha === sha && entry.outcome === 'success'
    && entry.business_readback?.status === 'passed'
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.deployment_id)
    && /^sha256:[a-f0-9]{64}$/.test(entry.image_id)
    && /^\d+\.\d+\.\d+$/.test(entry.version);
}

export async function hasSuccessfulRelease(ancestor, successor, { mergedAt, receipt }) {
  if (!successful(receipt, successor)) return false;
  const { createRuntime } = await loadDeploymentRetentionRuntime();
  const runtime = await createRuntime();
  if (!runtime) return false;
  const { store } = runtime;
  const before = await store.read('ledger.json');
  if (before?.schema_version !== 1 || before.pending !== null || !Array.isArray(before.successes)
    || before.successes.length > 128 || !Number.isSafeInteger(before.generation)) return false;

  const { container_id, ...current } = receipt;
  if (!container_id || !isDeepStrictEqual(before.successes[0], current)) return false;
  const original = before.successes.find(entry => entry?.git_sha === ancestor);
  if (!successful(original, ancestor) || original.deployment_id === current.deployment_id
    || original.image_id === current.image_id || !(Date.parse(mergedAt) <= Date.parse(original.confirmed_at)
      && Date.parse(original.confirmed_at) <= Date.parse(current.confirmed_at))) return false;

  const row = await store.read('deployment-' + original.deployment_id + '.json');
  return row?.request?.deployment_id === original.deployment_id
    && row.request.git_sha === ancestor && row.request.version === original.version
    && (row.target_image_id == null || row.target_image_id === original.image_id)
    && isDeepStrictEqual(row.receipt, original)
    && isDeepStrictEqual(await store.read('ledger.json'), before);
}
