import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeMapManifest } from './map-manifest-schema.js';
import { CANVAS_SOURCE, canvasSourceFailure, sha256 } from './canvas-batch-source-policy.js';

const require = createRequire(import.meta.url);

export const CANVAS_STORAGE_SCOPE = 'toonflow-canvas-storage';
export const CANVAS_STORAGE_NODE = 'canvas_materials';
export const CANVAS_STORAGE_ADAPTER = 'canvas-storage-hotfix-v1';
export const STORAGE_REGRESSION_PATH = '.github/workflows/serverBuild.yml';
export const WITNESS_REPO = 'perfectuser21/cecelia';
export const STORAGE_CASES = Object.freeze({
  'trim-store-quota': Object.freeze({
    path: 'apps/server/scripts/trimStore.ts',
    assertionKey: 'canvas_storage_trim_store_quota',
    witnessPath: 'packages/brain/canvas-storage-witness/test_trim_store_quota.py',
    assertionPath: 'deploy/delivery/tests/test_trim_store_quota.py',
  }),
  'canvas-upload-persistence': Object.freeze({
    path: 'apps/web/src/pages/workspace/panels/canvas/index.vue',
    assertionKey: 'canvas_storage_canvas_upload_persistence',
    witnessPath: 'packages/brain/canvas-storage-witness/test_canvas_upload_persistence.py',
    assertionPath: 'deploy/delivery/tests/test_canvas_upload_persistence.py',
  }),
});
export const STORAGE_ASSERTION_KEYS = Object.freeze(Object.values(STORAGE_CASES).map(item => item.assertionKey));
export const STORAGE_PATHS = Object.freeze(Object.values(STORAGE_CASES).map(item => item.path).sort());
export const STORAGE_CANDIDATE_PATHS = Object.freeze([
  STORAGE_REGRESSION_PATH,
  ...STORAGE_PATHS,
  ...Object.values(STORAGE_CASES).map(item => item.assertionPath),
].sort());

export const GIT_SHA = /^[a-f0-9]{40}$/;
export const DIGEST = /^[a-f0-9]{64}$/;
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function exactFields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
}

function validBlobPin(pin) {
  return exactFields(pin, ['blob_sha', 'sha256'])
    && GIT_SHA.test(pin.blob_sha ?? '') && DIGEST.test(pin.sha256 ?? '');
}

function validatePinset(value, paths) {
  return exactFields(value, ['revision', 'tree', 'blobs'])
    && GIT_SHA.test(value.revision ?? '') && GIT_SHA.test(value.tree ?? '')
    && exactFields(value.blobs, paths)
    && Object.values(value.blobs).every(validBlobPin);
}

export function readCanvasStoragePolicy(record = require('./canvas-storage-approval.json')) {
  if (!exactFields(record, ['status', 'decision_id', 'value_stream_id', 'capability_id', 'product', 'witness', 'native_regression'])
    || record.status !== 'approved' || !UUID.test(record.decision_id ?? '')
    || record.value_stream_id !== CANVAS_SOURCE.stream_id || record.capability_id !== CANVAS_SOURCE.capability_id
    || !validatePinset(record.product, STORAGE_PATHS)
    || !validatePinset(record.witness, Object.values(STORAGE_CASES).map(item => item.witnessPath))
    || !validBlobPin(record.native_regression)) {
    throw canvasSourceFailure('canvas_storage_policy_unavailable');
  }
  return {
    ...structuredClone(record),
    policy_digest: sha256(canonicalizeMapManifest(record)),
  };
}

export function storageRegistryConfig(policy) {
  return {
    source_repo: CANVAS_SOURCE.source_repo,
    source_revision: policy.product.revision,
    policy_digest: policy.policy_digest,
  };
}
