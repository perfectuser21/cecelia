export const F1_SOURCE_PATH = 'packages/brain/f1-authority.json';
export const F1_IDENTITY = Object.freeze({
  repo: 'perfectuser21/cecelia', workflow_id: '3c55862e-8507-4e8f-a249-a2db302a0c69',
  activity_id: 'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b', capability_id: 'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',
  cell_id: 'c99aaaae-0eb3-4fce-980f-0a8a3ab6569a',
});
export const F1_LAYERS = Object.freeze(['scripted', 'unexpected_observation', 'exploration']);
export const F1_PROMISE = '没过真环境人形三层验收（剧本/意外观察/探索）的代码合不进 main';
export const F1_POLICY_PATHS = Object.freeze([
  'packages/brain/src/f1-authority-source/source.js',
  'packages/brain/src/f1-authority-source/policy.js',
  'packages/brain/src/f1-authority-source/git-source.js',
  'packages/brain/src/f1-authority-source/main-snapshot.js',
  'packages/brain/src/f1-authority-source/candidate-impact.js',
  'packages/brain/src/map/radius.js',
  'packages/brain/src/f1-authority-evidence/evidence.js',
  'packages/brain/src/routes/coding-merge-gate.js',
  'packages/brain/src/lib/managed-github-candidate.js',
  'packages/brain/src/lib/poteto-independent-e2e.js',
  'packages/brain/scripts/fleet-worker/poteto-qa-probe.mjs',
  'packages/brain/scripts/fleet-worker/poteto-qa-issuer.mjs',
  'packages/brain/scripts/fleet-worker/poteto-qa-ledger.mjs',
  'packages/brain/scripts/fleet-worker/poteto-qa-codex.mjs',
  'packages/brain/scripts/fleet-worker/poteto-qa-launch.mjs',
  'packages/brain/src/execution-directory/coding-worker.js',
  'packages/brain/scripts/fleet-worker/coding-http.cjs',
  'packages/brain/scripts/fleet-worker/coding-runner.cjs',
  'packages/brain/src/lib/consumer-evidence-store.js',
  'packages/brain/src/lib/consumer-source-set.js',
  'packages/brain/src/workflow-authoring/fixed-git-source.js',
  'packages/brain/scripts/sync-steps-from-workspace.mjs',
  'packages/brain/src/lib/coding-pathway-completion.js',
  'packages/brain/src/lib/task-type-registry.js',
]);
export const F1_SUPPORT_PATHS = Object.freeze([
  'packages/brain/scripts/f1-authority/runtime.mjs',
  'packages/brain/scripts/f1-authority/sandbox.mjs',
]);
export const F1_RUNTIME_PATHS = Object.freeze([
  ...F1_POLICY_PATHS,...F1_SUPPORT_PATHS,
  'packages/brain/scripts/f1-authority/target.mjs',
  'packages/brain/scripts/f1-authority/runtime.integration.mjs',
  'packages/brain/assertions/f1-authority.test.mjs',
  'packages/brain/Dockerfile.f1-qa',
  'packages/brain/migrations/513_definition_versions.sql',
]);
export const SHA = /^[a-f0-9]{40}$/;
export const HASH = /^[a-f0-9]{64}$/;
export function sourceFailure(code, status = 422) { return Object.assign(new Error(code), {code, status}); }
export function validateF1Definition(value) {
  const fields = 'activity_id,capability_id,layers,promise,schema_version,workflow_id';
  if (!value || Array.isArray(value) || Object.keys(value).sort().join(',') !== fields
    || value.schema_version !== 'f1-authority/v1' || value.promise !== F1_PROMISE
    || ['workflow_id', 'activity_id', 'capability_id'].some(key => value[key] !== F1_IDENTITY[key])
    || !Array.isArray(value.layers) || value.layers.length !== F1_LAYERS.length) throw sourceFailure('F1_SOURCE_DEFINITION_INVALID');
  const layers = F1_LAYERS.map(layer => {
    const matches = value.layers.filter(item => item?.layer === layer);
    const item = matches[0];
    if (matches.length !== 1 || Object.keys(item).sort().join(',') !== 'case_id,content_sha256,criterion,driver_path,layer'
      || item.case_id !== `f1.${layer}` || item.driver_path !== `packages/brain/scripts/f1-authority/${layer}.mjs`
      || typeof item.criterion !== 'string' || !item.criterion.trim() || item.criterion.length > 256
      || !HASH.test(item.content_sha256 ?? '')) throw sourceFailure('F1_SOURCE_LAYER_INVALID');
    return {...item};
  });
  if (new Set(layers.map(item => item.criterion)).size !== layers.length) throw sourceFailure('F1_SOURCE_LAYER_INVALID');
  return {...value, layers};
}
