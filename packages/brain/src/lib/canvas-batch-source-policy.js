import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const CANVAS_SOURCE = freeze(require('./canvas-batch-source-policy.json'));
if (CANVAS_SOURCE.schema_version !== 1) throw new Error('Unsupported Canvas source policy version');

export const CANVAS_SOURCE_PROTOCOL = 'canvas-batch-source-v1';
export const CANVAS_MIGRATION_EVIDENCE = 'canvas_source_migration';
export const CANVAS_REQUEST_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const CANVAS_ASSERTION_REF = `manual:bun test ${CANVAS_SOURCE.assertion_path} --test-name-pattern=groups`;
export const CANVAS_MASHUP_OUTPUT_ASSERTION_REF = `manual:bun test ${CANVAS_SOURCE.assertion_path} --test-name-pattern=authorized`;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const successorPolicy = freeze({
  ...CANVAS_SOURCE,
  schema_version: 2,
  source_revision: '3d78ec80b2810be4bf32fb23e9279b3944066828',
  source_tree: 'c40bcdc05083636501001ff0012d9b87285e7c9d',
  predecessor: CANVAS_SOURCE.source_revision,
  baseline_changes: [
    'deploy/delivery/backupVolume.py',
    'deploy/delivery/canvasUnavailable.conf',
    'deploy/delivery/readme.md',
    'deploy/delivery/volumeSnapshot.py',
  ],
});
const v3Policy = freeze({
  ...successorPolicy,
  schema_version: 3,
  source_revision: 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8',
  source_tree: 'd8c1c71fb5b94ec228b13dea92426d0973c149b2',
  predecessor: successorPolicy.source_revision,
  baseline_changes: ['packages/nodes/mashupNode/src/index.vue'],
  blobs: {
    ...successorPolicy.blobs,
    'packages/nodes/mashupNode/src/index.vue': {
      blob_sha: '3a05866fa5d3de01986be0162e909973a33e468b',
      sha256: '2e04e1e602812e4df0b70d8e96b346319d0b6908479191e85f9285794206277a',
    },
  },
});

function sourceVersion(policy) {
  const { schema_version: version, source_repo: repo, source_revision: revision, source_tree: tree } = policy;
  return freeze({
    version, policy, identity: { repo, revision, tree },
    registryConfig: { source_repo: repo, source_revision: revision },
    digest: sha256(JSON.stringify(policy)),
  });
}

export const CANVAS_INITIAL_VERSION = sourceVersion(CANVAS_SOURCE);
const v2 = sourceVersion(successorPolicy);
export { v2 as CANVAS_SUCCESSOR_VERSION };
const v3 = sourceVersion(v3Policy);
export const CANVAS_SOURCE_VERSIONS = Object.freeze([CANVAS_INITIAL_VERSION, v2, v3]);
export const CANVAS_SOURCE_EDGES = freeze([
  { from: CANVAS_INITIAL_VERSION, to: v2 },
  { from: v2, to: v3 },
]);

export const canvasPolicyDigest = CANVAS_INITIAL_VERSION.digest;
export const CANVAS_REGISTRY_CONFIG = CANVAS_INITIAL_VERSION.registryConfig;

export function isCanvasRepository(repo) {
  if (typeof repo !== 'string') return false;
  const value = repo.trim().toLowerCase().replace(/\.git$/, '');
  return value === CANVAS_SOURCE.scope_key || [
    '', 'https://github.com/', 'ssh://git@github.com/', 'git@github.com:', 'github.com/',
  ].some(prefix => value === `${prefix}${CANVAS_SOURCE.source_repo}`);
}

export function canvasSourceFailure(code, status = 409) {
  return Object.assign(new Error(code), { code, status });
}
