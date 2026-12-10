import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeMapManifest } from './map-manifest-schema.js';
import {
  CANVAS_ASSERTION_REF, CANVAS_MASHUP_OUTPUT_ASSERTION_REF, CANVAS_SOURCE, canvasSourceFailure, sha256,
} from './canvas-batch-source-policy.js';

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
export const STORAGE_PATHS = Object.freeze(Object.values(STORAGE_CASES).map(item => item.path).sort());
export const STORAGE_CANDIDATE_PATHS = Object.freeze([
  STORAGE_REGRESSION_PATH,
  ...STORAGE_PATHS,
  ...Object.values(STORAGE_CASES).map(item => item.assertionPath),
].sort());

export const GIT_SHA = /^[a-f0-9]{40}$/;
export const DIGEST = /^[a-f0-9]{64}$/;
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const CANVAS_SHARED_ASSETS_SCOPE = 'toonflow-canvas-shared-assets';
export const CANVAS_SHARED_ASSETS_BASE = 'ee849f8b15d29e4242a38ea65854b61c045fc801';
export const CANVAS_STAGING_WAN_RECOVERY_SCOPE = 'toonflow-staging-wan-release-recovery';
export const CANVAS_STAGING_WAN_RECOVERY_BASE = 'b3e8b292f00a9bb5708a6093d3019f4c4456ee24';
export const CANVAS_CUMULATIVE_BROWSER_SCOPE = 'toonflow-cumulative-browser-storage';
export const CANVAS_CUMULATIVE_BROWSER_BASE = '23fae90c75b2b696bde7915eee326518d0648583';
export const CANVAS_ASSET_DETAILS_SCOPE = 'toonflow-asset-library-details';
export const CANVAS_ASSET_DETAILS_BASE = 'f8833f683c00d435ccba748be157187fcd2d1233';
export const CANVAS_MASHUP_FIFTEEN_SCOPE = 'toonflow-mashup-fifteen';
export const CANVAS_MASHUP_FIFTEEN_BASE = 'f8833f683c00d435ccba748be157187fcd2d1233';
export const CANVAS_LIVE_CAPACITY_SCOPE = 'toonflow-live-capacity';
export const CANVAS_LIVE_CAPACITY_BASE = 'f8833f683c00d435ccba748be157187fcd2d1233';
export const CANVAS_LIVE_CAPACITY_NODE = 'canvas_live_capacity';
export const CANVAS_LIVE_CAPACITY_V2_SCOPE = 'toonflow-live-capacity-v2';
export const CANVAS_LIVE_CAPACITY_V2_BASE = '2db20d185150baed191f85ad0398abd321124e7e';
export const CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE = 'toonflow-mashup-output-actions';
export const CANVAS_MASHUP_OUTPUT_ACTIONS_BASE = 'e15cdd6373804ba7edcc0ad1d0b3866ff013c273';
export const CANVAS_FAILED_BACKUP_RETENTION_SCOPE = 'toonflow-failed-backup-retention';
export const CANVAS_FAILED_BACKUP_RETENTION_BASE = '7f6e88e4971ffa1f67728f1e83b2aa98611ac618';

export const RELEASE_STORAGE_SCOPE = 'toonflow-release-storage-preflight-retention';
export const RELEASE_STORAGE_BASE = 'b54e25a45d97b93a1858015107273c2ef1d14f96';
const releaseStorageCandidatePaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  'Dockerfile',
  'deploy/delivery/readme.md',
  'deploy/delivery/releaseHost.py',
  'deploy/delivery/releaseImageRetention.py',
  'deploy/delivery/releaseReadiness.py',
  'deploy/delivery/stagingBackupArchive.py',
  'deploy/delivery/stagingBackupRetention.py',
  'deploy/delivery/volumeSnapshot.py',
]);
const releaseStorageWitness = 'packages/brain/canvas-storage-witness/test_release_storage_preflight_retention.py';

const failedBackupRetentionPaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  'deploy/delivery/backupVolume.py',
  'deploy/delivery/readme.md',
  'deploy/delivery/releaseHost.py',
  'deploy/delivery/stagingBackupRetention.py',
]);
const failedBackupRetentionWitness = 'packages/brain/canvas-storage-witness/test_staging_failed_backup_retention.py';

const cumulativeBrowserTest = 'deploy/delivery/tests/testCreativeSharedAssets.py';
const stagingWanRecoveryPaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  'deploy/delivery/readme.md',
  'deploy/delivery/releaseHost.py',
]);
const stagingWanRecoveryWitness = 'packages/brain/canvas-storage-witness/test_staging_wan_rejection.py';

const sharedAssetsPaths = Object.freeze([
  'apps/server/src/routes/assets/list.ts',
  'apps/server/src/routes/assets/read.ts',
  'apps/server/src/utils/assets/index.ts',
  'apps/server/src/utils/multiTenant/index.ts',
  'apps/server/src/utils/multiTenant/runtime.ts',
  'apps/server/src/utils/workspace/quota.ts',
  'apps/web/src/bootstrap/multiTenant.ts',
  'apps/web/src/pages/home/index.vue',
  'apps/web/src/pages/workspace/panels/canvas/components/assetBrowser.vue',
  'apps/web/src/pages/workspace/panels/canvas/components/assetLibrary.vue',
  'apps/web/src/pages/workspace/panels/canvas/components/canvasControls.vue',
  'apps/web/src/pages/workspace/panels/canvas/index.vue',
  'apps/web/src/stores/multiTenant.ts',
  'packages/multiTenant/auth/index.ts',
  'packages/multiTenant/userWeb/types.ts',
  'packages/nodeShared/src/useNodeReferences.ts',
].sort());
const sharedAssetsCases = Object.freeze([Object.freeze({
  caseId: 'creative-shared-assets',
  assertionKey: 'canvas_creative_shared_assets',
  witnessPath: 'packages/brain/canvas-storage-witness/test_creative_shared_assets.py',
  assertionPath: 'packages/brain/canvas-storage-witness/test_creative_shared_assets.py',
})]);

const assetDetailsPaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  'apps/server/src/router.ts',
  'apps/server/src/routes/assets/list.ts',
  'apps/server/src/utils/assets/index.ts',
  'apps/server/src/utils/multiTenant/runtime.ts',
  'apps/web/src/pages/workspace/panels/canvas/components/assetBrowser.vue',
  'apps/web/src/pages/workspace/panels/canvas/components/assetLibrary.vue',
  cumulativeBrowserTest,
].sort());
const assetDetailsCandidatePaths = Object.freeze([
  ...assetDetailsPaths.filter(path => path !== STORAGE_REGRESSION_PATH),
  'apps/server/src/routes/assets/cover.ts',
  'apps/server/src/routes/assets/tags.ts',
  'apps/server/src/utils/assets/cover.ts',
  'apps/server/src/utils/assets/tags.ts',
  'apps/web/src/pages/workspace/panels/canvas/components/assetDetails.ts',
  'apps/web/src/pages/workspace/panels/canvas/components/assetVideoCover.vue',
].sort());

const mashupFifteenCandidatePaths = Object.freeze([
  CANVAS_SOURCE.assertion_path,
  'packages/nodeShared/src/concatVideo.ts',
  'packages/nodes/mashupNode/src/index.vue',
  'packages/nodes/mashupNode/src/mashupBatch.ts',
  'packages/nodes/videoConcatNode/src/index.vue',
].sort());

const liveCapacityPaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  CANVAS_SOURCE.assertion_path,
  'apps/server/src/routes/workspaces/files/write.ts',
  'apps/server/src/utils/workspace/projectQuota.ts',
  'apps/server/src/utils/workspace/quota.ts',
  'apps/web/src/lib/workspaceFiles.ts',
  'deploy/delivery/readme.md',
  'deploy/delivery/restoreVolume.py',
  'deploy/quota/quotaHelper.py',
  'deploy/quota/readme.md',
  'packages/nodeShared/src/concatVideo.ts',
  'packages/nodes/mashupNode/readme.md',
].sort());

const liveCapacityProfile = Object.freeze({
  name: '画布成片与账号容量',
  reason: '固定范围覆盖成片保存、账号限额迁移及对应回归',
  nodeKey: CANVAS_LIVE_CAPACITY_NODE,
  paths: liveCapacityPaths,
  candidatePaths: Object.freeze([
    ...liveCapacityPaths.filter(path => path !== STORAGE_REGRESSION_PATH),
    'apps/server/src/utils/workspace/upload.ts',
  ].sort()),
  candidateTestPath: CANVAS_SOURCE.assertion_path,
  externalWitness: true,
  witnessRepo: CANVAS_SOURCE.source_repo,
});
const liveCapacityWitness = Object.freeze({
  witnessPath: CANVAS_SOURCE.assertion_path,
  assertionPath: CANVAS_SOURCE.assertion_path,
  assertionRef: CANVAS_ASSERTION_REF,
});

const mashupOutputActionsPaths = Object.freeze([
  STORAGE_REGRESSION_PATH,
  CANVAS_SOURCE.assertion_path,
  'apps/server/src/router.ts',
  'apps/server/src/utils/assets/index.ts',
  'apps/server/src/utils/multiTenant/runtime.ts',
  'apps/server/src/utils/workspace/mashupZip.ts',
  'apps/web/src/pages/workspace/canvasFile.ts',
  'apps/web/src/pages/workspace/panels/canvas/canvasHost.vue',
  'apps/web/src/pages/workspace/panels/canvas/components/assetLibrary.vue',
  'apps/web/src/pages/workspace/panels/canvas/index.vue',
  'packages/nodeScaffold/src/nodeDocument.ts',
  'packages/nodes/mashupNode/src/index.vue',
].sort());

const storageScopeProfiles = Object.freeze({
  [CANVAS_STORAGE_SCOPE]: Object.freeze({
    scope: CANVAS_STORAGE_SCOPE,
    adapter: CANVAS_STORAGE_ADAPTER,
    name: '画布素材持久化',
    reason: '固定范围仅覆盖两个持久化热修',
    paths: STORAGE_PATHS,
    candidatePaths: STORAGE_CANDIDATE_PATHS,
    cases: Object.freeze(Object.entries(STORAGE_CASES).map(([caseId, item]) => Object.freeze({ caseId, ...item }))),
    approval: () => require('./canvas-storage-approval.json'),
  }),
  [CANVAS_SHARED_ASSETS_SCOPE]: Object.freeze({
    scope: CANVAS_SHARED_ASSETS_SCOPE,
    adapter: 'canvas-shared-assets-v1',
    name: '创作端共享素材',
    reason: '固定范围仅覆盖创作端共享素材的授权、入库和画布引用',
    revision: CANVAS_SHARED_ASSETS_BASE,
    paths: sharedAssetsPaths,
    candidatePaths: sharedAssetsPaths,
    externalWitness: true,
    cases: sharedAssetsCases,
    approval: () => require('./canvas-shared-assets-approval.json'),
  }),
  [CANVAS_STAGING_WAN_RECOVERY_SCOPE]: Object.freeze({
    scope: CANVAS_STAGING_WAN_RECOVERY_SCOPE,
    adapter: 'canvas-staging-wan-release-recovery-v1',
    name: '香港万相发布验收恢复',
    reason: '固定范围仅覆盖香港发布验收对明确万相账号拒绝的恢复',
    revision: CANVAS_STAGING_WAN_RECOVERY_BASE,
    paths: stagingWanRecoveryPaths,
    candidatePaths: stagingWanRecoveryPaths,
    externalWitness: true,
    cases: Object.freeze([Object.freeze({
      caseId: 'staging-wan-release-recovery',
      assertionKey: 'canvas_staging_wan_release_recovery',
      witnessPath: stagingWanRecoveryWitness,
      assertionPath: stagingWanRecoveryWitness,
    })]),
    approval: () => require('./canvas-staging-wan-release-recovery-approval.json'),
  }),
  [CANVAS_CUMULATIVE_BROWSER_SCOPE]: Object.freeze({
    scope: CANVAS_CUMULATIVE_BROWSER_SCOPE,
    adapter: 'canvas-cumulative-browser-storage-v1',
    name: '画布存储累计浏览器回归',
    reason: '固定范围仅覆盖共享素材与画布存储的浏览器回归测试和持续集成配置',
    revision: CANVAS_CUMULATIVE_BROWSER_BASE,
    paths: Object.freeze([STORAGE_REGRESSION_PATH]),
    candidatePaths: Object.freeze([STORAGE_REGRESSION_PATH, cumulativeBrowserTest]),
    candidateTestPath: cumulativeBrowserTest,
    externalWitness: true,
    cases: Object.freeze([Object.freeze({
      ...sharedAssetsCases[0],
      caseId: 'cumulative-browser-storage',
      assertionKey: 'canvas_cumulative_browser_storage',
    })]),
    approval: () => require('./canvas-cumulative-browser-storage-approval.json'),
  }),
  [CANVAS_ASSET_DETAILS_SCOPE]: Object.freeze({
    scope: CANVAS_ASSET_DETAILS_SCOPE,
    adapter: 'canvas-asset-library-details-v1',
    name: '共享素材卡片',
    reason: '固定范围仅覆盖共享素材的封面、大小、标签及累计浏览器回归',
    revision: CANVAS_ASSET_DETAILS_BASE,
    paths: assetDetailsPaths,
    candidatePaths: assetDetailsCandidatePaths,
    candidateTestPath: cumulativeBrowserTest,
    externalWitness: true,
    cases: Object.freeze([Object.freeze({
      ...sharedAssetsCases[0],
      caseId: 'asset-library-details',
      assertionKey: 'canvas_asset_library_details',
    })]),
    approval: () => require('./canvas-asset-library-details-approval.json'),
  }),
  [CANVAS_MASHUP_FIFTEEN_SCOPE]: Object.freeze({
    scope: CANVAS_MASHUP_FIFTEEN_SCOPE,
    adapter: 'canvas-mashup-fifteen-v1',
    name: '批量混剪十五段',
    reason: '固定范围仅覆盖批量混剪十五段与原有画布回归',
    revision: CANVAS_MASHUP_FIFTEEN_BASE,
    nodeKey: CANVAS_SOURCE.node_key,
    paths: Object.freeze([STORAGE_REGRESSION_PATH, ...mashupFifteenCandidatePaths]),
    candidatePaths: mashupFifteenCandidatePaths,
    candidateTestPath: CANVAS_SOURCE.assertion_path,
    externalWitness: true,
    witnessRepo: CANVAS_SOURCE.source_repo,
    cases: Object.freeze([Object.freeze({
      caseId: 'mashup-fifteen',
      assertionKey: 'canvas_mashup_fifteen',
      witnessPath: CANVAS_SOURCE.assertion_path,
      assertionPath: CANVAS_SOURCE.assertion_path,
      assertionRef: CANVAS_ASSERTION_REF,
    })]),
    approval: () => require('./canvas-mashup-fifteen-approval.json'),
  }),
  [CANVAS_LIVE_CAPACITY_SCOPE]: Object.freeze({
    ...liveCapacityProfile,
    scope: CANVAS_LIVE_CAPACITY_SCOPE,
    adapter: 'canvas-live-capacity-v1',
    revision: CANVAS_LIVE_CAPACITY_BASE,
    cases: Object.freeze([Object.freeze({
      ...liveCapacityWitness,
      caseId: 'live-capacity',
      assertionKey: 'canvas_live_capacity',
    })]),
    approval: () => require('./canvas-live-capacity-approval.json'),
  }),
  [CANVAS_LIVE_CAPACITY_V2_SCOPE]: Object.freeze({
    ...liveCapacityProfile,
    scope: CANVAS_LIVE_CAPACITY_V2_SCOPE,
    adapter: 'canvas-live-capacity-v2',
    revision: CANVAS_LIVE_CAPACITY_V2_BASE,
    cases: Object.freeze([Object.freeze({
      ...liveCapacityWitness,
      caseId: 'live-capacity-v2',
      assertionKey: 'canvas_live_capacity_v2',
    })]),
    approval: () => require('./canvas-live-capacity-v2-approval.json'),
  }),
  [CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE]: Object.freeze({
    scope: CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE,
    adapter: 'canvas-mashup-output-actions-v1',
    name: '成片转素材与删除',
    reason: '固定范围覆盖成片转为素材、删除成片及对应回归',
    revision: CANVAS_MASHUP_OUTPUT_ACTIONS_BASE,
    paths: mashupOutputActionsPaths,
    candidatePaths: Object.freeze([
      ...mashupOutputActionsPaths.filter(path => path !== STORAGE_REGRESSION_PATH),
      'apps/server/src/routes/workspaces/promoteMashupAsset.ts',
    ].sort()),
    candidateTestPath: CANVAS_SOURCE.assertion_path,
    externalWitness: true,
    witnessRepo: CANVAS_SOURCE.source_repo,
    cases: Object.freeze([Object.freeze({
      caseId: 'mashup-output-actions',
      assertionKey: 'canvas_mashup_output_actions',
      witnessPath: CANVAS_SOURCE.assertion_path,
      assertionPath: CANVAS_SOURCE.assertion_path,
      assertionRef: CANVAS_MASHUP_OUTPUT_ASSERTION_REF,
    })]),
    approval: () => require('./canvas-mashup-output-actions-approval.json'),
    candidateSuccessor: Object.freeze(require('./canvas-mashup-output-actions-successor.json')),
  }),
  [RELEASE_STORAGE_SCOPE]: Object.freeze({
    scope: RELEASE_STORAGE_SCOPE,
    adapter: 'canvas-release-storage-preflight-retention-v1',
    name: '双站发布容量和退役镜像',
    reason: '主理人批准单一发布控制器候选的容量预检与归档回收',
    revision: RELEASE_STORAGE_BASE,
    nodeKey: CANVAS_LIVE_CAPACITY_NODE,
    paths: releaseStorageCandidatePaths,
    baselinePaths: Object.freeze(releaseStorageCandidatePaths.filter(path => path !== 'deploy/delivery/releaseImageRetention.py')),
    candidatePaths: releaseStorageCandidatePaths,
    externalWitness: true,
    cases: Object.freeze([Object.freeze({
      caseId: 'release-storage-preflight-retention',
      assertionKey: 'canvas_release_storage_preflight_retention',
      witnessPath: releaseStorageWitness,
      assertionPath: releaseStorageWitness,
    })]),
    approval: () => require('./canvas-release-storage-approval.json'),
  }),
  [CANVAS_FAILED_BACKUP_RETENTION_SCOPE]: Object.freeze({
    scope: CANVAS_FAILED_BACKUP_RETENTION_SCOPE,
    adapter: 'canvas-failed-backup-retention-v1',
    name: '失败备份保留与空间审计',
    reason: '固定范围覆盖失败备份恢复、归档前云端复读及备份空间审计',
    revision: CANVAS_FAILED_BACKUP_RETENTION_BASE,
    nodeKey: CANVAS_LIVE_CAPACITY_NODE,
    paths: failedBackupRetentionPaths,
    candidatePaths: failedBackupRetentionPaths,
    externalWitness: true,
    cases: Object.freeze([Object.freeze({
      caseId: 'failed-backup-retention',
      assertionKey: 'canvas_failed_backup_retention',
      witnessPath: failedBackupRetentionWitness,
      assertionPath: failedBackupRetentionWitness,
    })]),
    approval: () => require('./canvas-failed-backup-retention-approval.json'),
  }),
});
export const CANVAS_STORAGE_SCOPE_NAMES = Object.freeze(Object.keys(storageScopeProfiles));

export function canvasStorageAssertionKeys(witnessRepo) {
  return Object.values(storageScopeProfiles)
    .filter(profile => (profile.witnessRepo ?? WITNESS_REPO) === witnessRepo)
    .flatMap(profile => profile.cases.map(item => item.assertionKey));
}

export function canvasStorageProfile(scope) {
  if (!Object.hasOwn(storageScopeProfiles, scope)) throw canvasSourceFailure('map_repo_scope_unbound');
  return storageScopeProfiles[scope];
}

export const canvasStorageNode = scope => canvasStorageProfile(scope).nodeKey ?? CANVAS_STORAGE_NODE;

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

export function readCanvasStoragePolicy(record, scope = CANVAS_STORAGE_SCOPE) {
  const profile = canvasStorageProfile(scope);
  if (record === undefined) {
    try { record = profile.approval(); }
    catch { throw canvasSourceFailure('canvas_storage_policy_unavailable'); }
  }
  const fields = ['status', 'decision_id', 'value_stream_id', 'capability_id', 'product', 'witness', 'native_regression'];
  if (profile.externalWitness) fields.push('candidate_tree');
  if (profile.candidateTestPath) fields.push('candidate_test');
  if (scope === RELEASE_STORAGE_SCOPE) fields.push('pull_request', 'candidate');
  if (!exactFields(record, fields)
    || (profile.externalWitness && !GIT_SHA.test(record.candidate_tree ?? ''))
    || record.status !== 'approved' || !UUID.test(record.decision_id ?? '')
    || record.value_stream_id !== CANVAS_SOURCE.stream_id || record.capability_id !== CANVAS_SOURCE.capability_id
    || (scope === RELEASE_STORAGE_SCOPE && (
      record.pull_request !== 175 || !validatePinset(record.candidate, profile.candidatePaths)
      || record.candidate.tree !== record.candidate_tree
      || !isDeepStrictEqual(record.candidate.blobs[STORAGE_REGRESSION_PATH], record.native_regression)))
    || !validatePinset(record.product, profile.baselinePaths ?? profile.paths)
    || (profile.revision && record.product.revision !== profile.revision)
    || !validatePinset(record.witness, profile.cases.map(item => item.witnessPath))
    || (profile.candidateTestPath && !validBlobPin(record.candidate_test))
    || !validBlobPin(record.native_regression)) {
    throw canvasSourceFailure('canvas_storage_policy_unavailable');
  }
  return {
    ...structuredClone(record),
    profile,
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
