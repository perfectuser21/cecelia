import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { readCanvasStorageSource } from '../../lib/canvas-storage-source.js';
import {
  RELEASE_STORAGE_SCOPE, CANVAS_SHARED_ASSETS_BASE, CANVAS_SHARED_ASSETS_SCOPE, CANVAS_STORAGE_NODE, CANVAS_STORAGE_SCOPE,
  STORAGE_CASES, STORAGE_CANDIDATE_PATHS, STORAGE_PATHS, STORAGE_REGRESSION_PATH, WITNESS_REPO, canvasStorageNode, canvasStorageProfile,
} from '../../lib/canvas-storage-policy.js';
import { canonicalizeMapManifest } from '../../lib/map-manifest-schema.js';

function fixtureApproval(productRepo, streamId, capabilityId, profile = canvasStorageProfile(CANVAS_STORAGE_SCOPE)) {
  const github = {};
  function pinset(repo, revision, tree, paths) {
    const api = `https://api.github.com/repos/${repo}/git/`;
    github[api + 'commits/' + revision] = { sha: revision, tree: { sha: tree } };
    const entries = [];
    const blobs = Object.fromEntries(paths.map(path => {
      const bytes = Buffer.from(`isolated fixed-Git fixture for ${path}`);
      const blob = createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
      entries.push({ path, type: 'blob', mode: '100644', sha: blob, size: bytes.length });
      github[api + 'blobs/' + blob] = { sha: blob, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') };
      return [path, { blob_sha: blob, sha256: createHash('sha256').update(bytes).digest('hex') }];
    }));
    github[api + 'trees/' + tree + '?recursive=1'] = { sha: tree, truncated: false, tree: entries };
    return { revision, tree, blobs };
  }
  const nativeRegression = pinset(productRepo, 'c'.repeat(40), '9'.repeat(40), [STORAGE_REGRESSION_PATH]);
  const candidateTest = profile.candidateTestPath && pinset(productRepo, '2'.repeat(40), '4'.repeat(40),
    [profile.candidateTestPath]).blobs[profile.candidateTestPath];
  return {
    github,
    approval: {
      native_regression: nativeRegression.blobs[STORAGE_REGRESSION_PATH],
      ...(profile.scope === RELEASE_STORAGE_SCOPE ? {
        pull_request: 175,
        candidate: pinset(productRepo, '7'.repeat(40), '6'.repeat(40), profile.candidatePaths),
      } : {}),
      ...(candidateTest ? { candidate_test: candidateTest } : {}),
      ...(profile.externalWitness ? { candidate_tree: '6'.repeat(40) } : {}),
      status: 'approved', decision_id: randomUUID(), value_stream_id: streamId, capability_id: capabilityId,
      product: pinset(productRepo, profile.revision ?? '99266784d44accf2c8c6b6f95e555eb49570781f',
        profile.revision ? '8'.repeat(40) : 'cbfe484d07fb7ebdf0abc9dcb5537c4e82f967c2', profile.baselinePaths ?? profile.paths),
      witness: pinset(profile.witnessRepo ?? WITNESS_REPO, 'a'.repeat(40), 'b'.repeat(40),
        profile.cases.map(item => item.witnessPath)),
    },
  };
}

async function verifyDecisionRevocationOrdering(pool, decisionId) {
  const merge = await pool.connect();
  const revoke = await pool.connect();
  let pending;
  try {
    await merge.query('BEGIN');
    await readCanvasStorageSource(merge, RELEASE_STORAGE_SCOPE, undefined, { lock: true });
    pending = revoke.query("UPDATE decisions SET status='pending' WHERE id=$1", [decisionId]);
    await vi.waitFor(async () => {
      const { rows: [row] } = await pool.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked',
        [merge.processID, revoke.processID]);
      expect(row.blocked).toBe(true);
    });
    await merge.query('COMMIT');
    expect((await pending).rowCount).toBe(1);
    await merge.query('BEGIN');
    await expect(readCanvasStorageSource(merge, RELEASE_STORAGE_SCOPE, undefined, { lock: true }))
      .rejects.toMatchObject({ code: 'canvas_storage_source_unavailable' });
  } finally {
    await merge.query('ROLLBACK');
    await pending;
    await revoke.query("UPDATE decisions SET status='active' WHERE id=$1", [decisionId]);
    revoke.release();
    merge.release();
  }
}

async function verifyOutputSuccessor({ db, post, fixture, profile, comparison, radius, diff, contractPath, registered, sourcePath, payload, entries, head }) {
  const revision = '8'.repeat(40);
  const tree = '1'.repeat(40);
  const additionalPath = 'apps/server/src/agent/assets.ts';
  const newTest = Buffer.from('isolated browser replay waits for the canceled dialog to close and imports a large asset');
  const blob = createHash('sha1').update(Buffer.from(`blob ${newTest.length}\0`)).update(newTest).digest('hex');
  const decisionId = randomUUID();
  const repoApi = `https://api.github.com/repos/${radius.repo}`;
  const candidateTreePath = `${repoApi}/git/trees/${tree}?recursive=1`;
  const replacementEntries = entries.map(entry => entry.path === profile.candidateTestPath
    ? { ...entry, sha: blob, size: newTest.length } : entry);
  const { github } = fixture;
  fixture.candidateSuccessor = {
    revision, tree, predecessorTree: fixture.approval.candidate_tree, additionalPath, decisionId,
    test: { blob_sha: blob, sha256: createHash('sha256').update(newTest).digest('hex') },
  };
  github[`${repoApi}/git/commits/${revision}`] = { sha: revision, tree: { sha: tree } };
  github[candidateTreePath] = { sha: tree, truncated: false, tree: replacementEntries };
  github[`${repoApi}/git/blobs/${blob}`] = {
    sha: blob, size: newTest.length, encoding: 'base64', content: newTest.toString('base64'),
  };
  const compare = `${repoApi}/compare/${radius.base_revision}...${revision}?per_page=100`;
  github[compare] = {
    ...comparison, ahead_by: 2, total_commits: 2, commits: [{ sha: head }, { sha: revision }],
    files: [...comparison.files, { filename: additionalPath, status: 'modified' }],
  };
  const changedFiles = [...profile.candidatePaths, additionalPath].sort();
  const request = { ...radius, head_revision: revision, changed_files: changedFiles };
  expect((await post('/map/radius', request, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
  await db().query(
    "INSERT INTO decisions(id,topic,status,category) VALUES($1,'成片大文件与浏览器回归后续固定候选','active','judgment')", [decisionId],
  );
  expect((await post('/map/radius', request, 200)).required_assertions).toEqual(registered.source.required_assertions);
  expect((await post(`${contractPath}/diff-evaluate`, { ...diff, head_revision: revision, changed_files: changedFiles }, 200)).gate).toBe('pass');
  expect((await post(sourcePath, payload, 200)).source).toEqual(registered.source);
  github[`${repoApi}/compare/${radius.base_revision}...${head}?per_page=100`] = comparison;
  expect((await post('/map/radius', radius, 200)).required_assertions).toEqual(registered.source.required_assertions);

  const unapproved = '9'.repeat(40);
  github[`${repoApi}/git/commits/${unapproved}`] = { sha: unapproved, tree: { sha: tree } };
  github[`${repoApi}/compare/${radius.base_revision}...${unapproved}?per_page=100`] = {
    ...github[compare], commits: [{ sha: head }, { sha: unapproved }],
  };
  expect((await post('/map/radius', { ...request, head_revision: unapproved }, 409)).code)
    .toBe('impact_anchor_missing');
  const approvedComparison = github[compare];
  github[compare] = { ...approvedComparison, files: comparison.files };
  expect((await post('/map/radius', request, 409)).code).toBe('canvas_storage_diff_paths_mismatch');
  github[compare] = approvedComparison;
  github[candidateTreePath].tree = entries;
  expect((await post('/map/radius', request, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
  github[candidateTreePath].tree = replacementEntries;
  github[compare] = { ...approvedComparison, files: [...approvedComparison.files, { filename: 'other.ts', status: 'added' }] };
  expect((await post('/map/radius', request, 409)).code).toBe('impact_anchor_missing');
}

export function canvasStorageReviewCases({ db, post, http, token, physicalRepo, registry, base: batchBase, streamId, capabilityId, configure, configureScoped }) {
  let verifiedStorageFixture;
  const priorScopes = new Map();
  describe('画布素材热修范围', () => {
    it('只认领两个固定文件共用的范围，保留真实独立断言并拒绝越界', async () => {
      const fixture = fixtureApproval(physicalRepo, streamId, capabilityId);
      const { approval, github } = fixture;
      configure(fixture);
      try {
        await db().query("INSERT INTO decisions(id,topic,status) VALUES($1,'画布素材热修 fixture','active')", [approval.decision_id]);
        const ownerRows = async () => (await db().query(
          'SELECT id, capability_code, parent_journey_id FROM capabilities WHERE parent_journey_id=$1 ORDER BY id', [streamId],
        )).rows;
        const ownerBefore = await ownerRows();
        const batchRadius = { repo: physicalRepo, base_revision: batchBase, changed_files: [], capability_ids: ['batch_mashup'] };
        const batchBefore = await post('/map/radius', batchRadius, 200);
        const sourcePath = '/implementation-ci/canvas-storage/source';
        const payload = { policy_digest: createHash('sha256').update(canonicalizeMapManifest(approval)).digest('hex') };
        await http().post('/api/brain' + sourcePath).set('X-Tenant-Id', 'tenant-no').set('X-Internal-Token', token)
          .send(payload).expect(400);
        expect((await post(sourcePath, { ...payload, path_prefixes: ['apps/'] }, 409)).error.code)
          .toBe('canvas_storage_policy_mismatch');
        const draft = JSON.parse(readFileSync(new URL('./canvas-storage-approval-draft.json', import.meta.url), 'utf8'));
        for (const rejected of [draft, { ...draft, status: 'approved' }, { ...approval, status: 'draft' },
          { ...approval, capability_id: randomUUID() }, { ...approval, value_stream_id: randomUUID() }]) {
          configure({ ...fixture, approval: rejected });
          expect((await post(sourcePath, payload, 409)).error.code).toBe('canvas_storage_policy_unavailable');
        }
        configure(fixture);
        const tamperedPath = Object.keys(github).find(path => path.includes(WITNESS_REPO) && path.includes('/blobs/'));
        const realBlob = github[tamperedPath];
        github[tamperedPath] = { ...realBlob, content: Buffer.from('wrong fixture').toString('base64') };
        expect((await post(sourcePath, payload, 422)).error.code).toBe('definition_source_invalid');
        github[tamperedPath] = realBlob;
        const registered = await post(sourcePath, payload, 201);
        expect((await post(sourcePath, payload, 200)).source).toEqual(registered.source);
        expect(await ownerRows()).toEqual(ownerBefore);
        expect(await post('/map/radius', batchRadius, 200)).toMatchObject({
          manifest_digest: batchBefore.manifest_digest, projection_digest: batchBefore.projection_digest,
          required_assertions: batchBefore.required_assertions,
        });
        const legacy = await post('/map/radius', {
          repo: 'legacy-canvas-check', base_revision: batchBase, changed_files: [], capability_ids: ['video_editing'],
        }, 200);
        expect(legacy.required_assertions).toEqual([]);
        const { required_assertions: requiredAssertions } = registered.source;
        expect(requiredAssertions.map(item => item.command)).toEqual(
          Object.values(STORAGE_CASES).map(item => `python3 -m pytest ${item.assertionPath}`),
        );
        const base = approval.product.revision;
        const head = 'd'.repeat(40);
        const repoApi = `https://api.github.com/repos/${physicalRepo}`;
        const comparePath = repoApi + `/compare/${base}...${head}?per_page=100`;
        const candidateTree = 'e'.repeat(40);
        github[repoApi + '/git/commits/' + head] = { sha: head, tree: { sha: candidateTree } };
        const cases = Object.values(STORAGE_CASES);
        const entries = cases.map(({ witnessPath, assertionPath }) => {
          const blob = approval.witness.blobs[witnessPath].blob_sha;
          const document = github[`https://api.github.com/repos/${WITNESS_REPO}/git/blobs/${blob}`];
          github[repoApi + '/git/blobs/' + blob] = document;
          return { path: assertionPath, sha: blob, mode: '100644', type: 'blob', size: document.size };
        });
        const { blob_sha: workflowSha } = approval.native_regression;
        entries.push({ path: STORAGE_REGRESSION_PATH, sha: workflowSha, mode: '100644', type: 'blob',
          size: github[repoApi + '/git/blobs/' + workflowSha].size });
        const candidateTreePath = repoApi + '/git/trees/' + candidateTree + '?recursive=1';
        github[candidateTreePath] = { sha: candidateTree, truncated: false, tree: entries };
        const combinedDiff = {
          status: 'ahead', base_commit: { sha: base }, merge_base_commit: { sha: base },
          ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: head }],
          files: STORAGE_CANDIDATE_PATHS.map(filename => ({ filename, status: (STORAGE_PATHS.includes(filename) || filename === STORAGE_REGRESSION_PATH) ? 'modified' : 'added' })),
        };
        github[comparePath] = combinedDiff;
        const intake = {
          title: '存储固定范围 fixture', task_type: 'dev', change_kind: 'capability_change',
          repo_hint: physicalRepo, map_scope_hint: [CANVAS_STORAGE_NODE], branch: 'cp-approved-storage-fixture',
          base_sha: base, payload: { headed_manual: true },
        };
        expect((await post('/tasks', { ...intake, source_id: randomUUID(), base_sha: 'c'.repeat(40) }, 409)).reason_code)
          .toBe('canvas_source_revision_mismatch');
        const task = await post('/tasks', { ...intake, source_id: randomUUID() }, 201);
        const claim = await post(`/tasks/${task.id}/claim`, { claimer: 'storage-head-fixture', start: true, lease_seconds: 3600 }, 200);
        expect(claim).toMatchObject({ claimed_by: 'storage-head-fixture', status: 'in_progress', executor_kind: 'headed-session' });
        const contractPath = `/tasks/${task.id}/impact-contract`;
        const input = {
          change_kind: 'capability_change', repo: physicalRepo, base_revision: base,
          affected_capabilities: [{ capability_id: CANVAS_STORAGE_NODE }], required_assertions: [],
        };
        expect((await post(contractPath, { ...input, required_assertions: requiredAssertions.slice(0, 1) }, 409)).reason)
          .toBe('canvas_source_assertion_mismatch');
        const contract = await post(contractPath, input, 201);
        expect(contract.contract_body.required_assertions).toEqual(requiredAssertions);
        const diffPath = contractPath + '/diff-evaluate';
        const diff = { head_revision: head, changed_files: STORAGE_CANDIDATE_PATHS, repo: registry };
        expect((await post(diffPath, diff, 200)).gate).toBe('pass');
        const radius = { repo: physicalRepo, base_revision: base, scope: CANVAS_STORAGE_SCOPE,
          head_revision: head, changed_files: [], capability_ids: [CANVAS_STORAGE_NODE] };
        github[candidateTreePath].tree = entries.map((entry, index) => index === 0 ? { ...entry, sha: 'f'.repeat(40) } : entry);
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        github[candidateTreePath].tree = entries.map((entry, index) => index === 0 ? { ...entry, mode: '120000' } : entry);
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        github[candidateTreePath].tree = entries.map(entry => entry.path === STORAGE_REGRESSION_PATH
          ? { ...entry, sha: 'f'.repeat(40) } : entry);
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        github[candidateTreePath].tree = entries;
        expect((await post('/map/radius', radius, 200)).affected_nodes)
          .toMatchObject([{ capability_id: CANVAS_STORAGE_NODE, owner: 'video_editing' }]);
        const audio = 'apps/server/src/routes/ffmpeg/separateAudio.ts';
        github[comparePath] = { ...combinedDiff, files: [...combinedDiff.files, { filename: audio, status: 'added' }] };
        expect((await post('/map/radius', radius, 409)).code).toBe('impact_anchor_missing');
        await post(diffPath, diff, 503);
        github[comparePath] = { ...combinedDiff, files: combinedDiff.files.slice(0, 1) };
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_diff_paths_mismatch');
        expect((await post('/map/radius', { ...radius, scope: 'toonflow-audio' }, 409)).code).toBe('map_repo_scope_unbound');
        verifiedStorageFixture = fixture;
      } finally {
        configure(null);
      }
    });

    it.each([
      ['shared-assets', CANVAS_SHARED_ASSETS_SCOPE, CANVAS_SHARED_ASSETS_BASE, 'canvas-shared-assets'],
      ['staging WAN rejection', 'toonflow-staging-wan-release-recovery',
        'b3e8b292f00a9bb5708a6093d3019f4c4456ee24', 'canvas-staging-wan-release-recovery'],
      ['cumulative browser storage', 'toonflow-cumulative-browser-storage',
        '23fae90c75b2b696bde7915eee326518d0648583', 'canvas-cumulative-browser-storage'],
      ['asset library details', 'toonflow-asset-library-details',
        'f8833f683c00d435ccba748be157187fcd2d1233', 'canvas-asset-library-details'],
      ['fifteen mashup slots', 'toonflow-mashup-fifteen',
        'f8833f683c00d435ccba748be157187fcd2d1233', 'canvas-mashup-fifteen'],
      ['live capacity hotfix', 'toonflow-live-capacity',
        'f8833f683c00d435ccba748be157187fcd2d1233', 'canvas-live-capacity'],
      ['live capacity hotfix v2', 'toonflow-live-capacity-v2',
        '2db20d185150baed191f85ad0398abd321124e7e', 'canvas-live-capacity-v2'],
      ['release storage', RELEASE_STORAGE_SCOPE,
        'b54e25a45d97b93a1858015107273c2ef1d14f96', 'canvas-release-storage-preflight-retention'],
      ['failed backup retention', 'toonflow-failed-backup-retention',
        '7f6e88e4971ffa1f67728f1e83b2aa98611ac618', 'canvas-failed-backup-retention'],
      ['mashup output actions', 'toonflow-mashup-output-actions',
        'e15cdd6373804ba7edcc0ad1d0b3866ff013c273', 'canvas-mashup-output-actions'],
    ])('admits the fixed %s candidate without changing prior assertions', async (name, scope, base, endpoint) => {
      const storageFixture = verifiedStorageFixture ?? fixtureApproval(physicalRepo, streamId, capabilityId);
      const profile = canvasStorageProfile(scope);
      const nodeKey = canvasStorageNode(scope);
      if (name === 'staging WAN rejection') {
        expect(profile.candidatePaths).toEqual([
          '.github/workflows/serverBuild.yml', 'deploy/delivery/readme.md', 'deploy/delivery/releaseHost.py',
        ]);
        expect(profile.cases.map(item => item.witnessPath)).toEqual([
          'packages/brain/canvas-storage-witness/test_staging_wan_rejection.py',
        ]);
      }
      if (name === 'cumulative browser storage') {
        expect(profile.paths).toEqual(['.github/workflows/serverBuild.yml']);
        expect(profile.candidatePaths).toEqual(['.github/workflows/serverBuild.yml', 'deploy/delivery/tests/testCreativeSharedAssets.py']);
        expect(profile.candidateTestPath).toBe('deploy/delivery/tests/testCreativeSharedAssets.py');
      }
      if (name === 'asset library details') {
        expect(profile.candidateTestPath).toBe('deploy/delivery/tests/testCreativeSharedAssets.py');
        expect(profile.paths).toContain('apps/server/src/routes/assets/list.ts');
        expect(profile.candidatePaths).toContain('apps/server/src/routes/assets/cover.ts');
        expect(profile.candidatePaths).toContain('apps/server/src/routes/assets/tags.ts');
      }
      if (name === 'fifteen mashup slots') {
        expect(profile.candidateTestPath).toBe('apps/server/src/utils/plugins/trustedNodeInitialization.test.ts');
        expect(profile.witnessRepo).toBe(physicalRepo);
        expect(profile.candidatePaths).toEqual([
          'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
          'packages/nodeShared/src/concatVideo.ts',
          'packages/nodes/mashupNode/src/index.vue',
          'packages/nodes/mashupNode/src/mashupBatch.ts',
          'packages/nodes/videoConcatNode/src/index.vue',
        ]);
      }
      if (name.startsWith('live capacity hotfix')) {
        expect(nodeKey).toBe('canvas_live_capacity');
        expect(profile.candidateTestPath).toBe('apps/server/src/utils/plugins/trustedNodeInitialization.test.ts');
        expect(profile.witnessRepo).toBe(physicalRepo);
        expect(profile.candidatePaths).toEqual([
          'apps/server/src/routes/workspaces/files/write.ts',
          'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
          'apps/server/src/utils/workspace/projectQuota.ts',
          'apps/server/src/utils/workspace/quota.ts',
          'apps/server/src/utils/workspace/upload.ts',
          'apps/web/src/lib/workspaceFiles.ts',
          'deploy/delivery/readme.md',
          'deploy/delivery/restoreVolume.py',
          'deploy/quota/quotaHelper.py',
          'deploy/quota/readme.md',
          'packages/nodeShared/src/concatVideo.ts',
          'packages/nodes/mashupNode/readme.md',
        ]);
      }
      if (name === 'failed backup retention') {
        expect(nodeKey).toBe('canvas_live_capacity');
        expect(profile.candidatePaths).toEqual([
          '.github/workflows/serverBuild.yml',
          'deploy/delivery/backupVolume.py',
          'deploy/delivery/readme.md',
          'deploy/delivery/releaseHost.py',
          'deploy/delivery/stagingBackupRetention.py',
        ]);
      }
      if (name === 'mashup output actions') {
        expect(nodeKey).toBe(CANVAS_STORAGE_NODE);
        expect(profile.candidatePaths).toEqual([
          'apps/server/src/router.ts',
          'apps/server/src/routes/workspaces/promoteMashupAsset.ts',
          'apps/server/src/utils/assets/index.ts',
          'apps/server/src/utils/multiTenant/runtime.ts',
          'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
          'apps/server/src/utils/workspace/mashupZip.ts',
          'apps/web/src/pages/workspace/canvasFile.ts',
          'apps/web/src/pages/workspace/panels/canvas/canvasHost.vue',
          'apps/web/src/pages/workspace/panels/canvas/components/assetLibrary.vue',
          'apps/web/src/pages/workspace/panels/canvas/index.vue',
          'packages/nodeScaffold/src/nodeDocument.ts',
          'packages/nodes/mashupNode/src/index.vue',
        ]);
      }
      const fixture = fixtureApproval(physicalRepo, streamId, capabilityId, profile);
      const { approval, github } = fixture;
      configure(storageFixture);
      try {
        await db().query("INSERT INTO decisions(id,topic,status) VALUES($1,$2,'active')", [approval.decision_id, name]);
        if (!verifiedStorageFixture) {
          const storageApproval = storageFixture.approval;
          await db().query("INSERT INTO decisions(id,topic,status) VALUES($1,'素材热修对照 fixture','active')", [storageApproval.decision_id]);
          await post('/implementation-ci/canvas-storage/source', {
            policy_digest: createHash('sha256').update(canonicalizeMapManifest(storageApproval)).digest('hex'),
          }, 201);
        }
        const priorInputs = [
          { repo: physicalRepo, base_revision: batchBase, changed_files: [], capability_ids: ['batch_mashup'] },
          { repo: physicalRepo, base_revision: storageFixture.approval.product.revision,
            changed_files: [], capability_ids: [CANVAS_STORAGE_NODE] },
        ];
        for (const [priorScope, priorFixture] of priorScopes) {
          configureScoped(priorScope, priorFixture);
          priorInputs.push({ repo: physicalRepo, base_revision: priorFixture.approval.product.revision,
            changed_files: [], capability_ids: [canvasStorageNode(priorScope)] });
        }
        configureScoped(scope, fixture);
        const prior = await Promise.all(priorInputs.map(input => post('/map/radius', input, 200)));
        const sourcePath = `/implementation-ci/${endpoint}/source`;
        const payload = { policy_digest: createHash('sha256').update(canonicalizeMapManifest(approval)).digest('hex') };
        const intake = {
          title: `固定候选准入 fixture ${name}`, task_type: 'dev', change_kind: 'bugfix',
          repo_hint: physicalRepo, map_scope_hint: [nodeKey], branch: `cp-approved-${endpoint}-fixture`,
          base_sha: base, payload: { headed_manual: true },
        };
        expect((await post('/tasks', { ...intake, source_id: randomUUID() }, 409)).reason_code)
          .toBe('canvas_storage_source_unavailable');
        await http().post('/api/brain' + sourcePath).set('X-Internal-Token', token)
          .set('X-Tenant-Id', 'wrong-tenant').send(payload).expect(400);
        expect((await post(sourcePath, { ...payload, path_prefixes: ['apps/'] }, 409)).error.code)
          .toBe('canvas_storage_policy_mismatch');
        await post('/implementation-ci/repositories', {
          scope_key: scope, repo: scope, adapter_key: 'legacy-ledger-v1',
          adapter_config: { source_repo: 'other/repo' },
        }, 409);
        const registered = await post(sourcePath, payload, 201);
        expect(registered.source).toMatchObject({ scope_key: scope, source_revision: base });
        if (scope === RELEASE_STORAGE_SCOPE) await verifyDecisionRevocationOrdering(db(), approval.decision_id);
        expect((await post(sourcePath, payload, 200)).source).toEqual(registered.source);
        await Promise.all(priorInputs.map(async (input, index) => {
          expect(await post('/map/radius', input, 200)).toMatchObject({
            scope_key: prior[index].scope_key,
            manifest_digest: prior[index].manifest_digest,
            projection_digest: prior[index].projection_digest,
            required_assertions: prior[index].required_assertions,
          });
        }));
        const task = await post('/tasks', { ...intake, source_id: randomUUID() }, 201);
        await post(`/tasks/${task.id}/claim`, { claimer: 'shared-assets-head-fixture', start: true, lease_seconds: 3600 }, 200);
        const contractPath = `/tasks/${task.id}/impact-contract`;
        const input = {
          change_kind: 'bugfix', repo: physicalRepo, base_revision: base,
          affected_capabilities: [{ capability_id: nodeKey }], required_assertions: [],
        };
        const contract = await post(contractPath, input, 201);
        expect(contract.contract_body.required_assertions).toEqual(registered.source.required_assertions);
        if (name === 'failed backup retention') {
          expect(registered.source.required_assertions[0]).toMatchObject({
            covers_capability_ids: ['canvas_live_capacity'],
            command: 'python3 -m pytest packages/brain/canvas-storage-witness/test_staging_failed_backup_retention.py',
          });
        }

        const head = '7'.repeat(40);
        const candidateTree = '6'.repeat(40);
        const repoApi = `https://api.github.com/repos/${physicalRepo}`;
        const candidateTreePath = `${repoApi}/git/trees/${candidateTree}?recursive=1`;
        const comparePath = `${repoApi}/compare/${base}...${head}?per_page=100`;
        const { blob_sha: workflowSha } = approval.native_regression;
        const entries = approval.candidate ? github[candidateTreePath].tree : [{ path: STORAGE_REGRESSION_PATH, sha: workflowSha, mode: '100644', type: 'blob',
          size: github[`${repoApi}/git/blobs/${workflowSha}`].size }];
        if (approval.candidate_test) {
          const { blob_sha: sha } = approval.candidate_test;
          entries.push({ path: profile.candidateTestPath, sha, mode: '100644', type: 'blob',
            size: github[`${repoApi}/git/blobs/${sha}`].size });
        }
        github[`${repoApi}/git/commits/${head}`] = { sha: head, tree: { sha: candidateTree } };
        github[candidateTreePath] = { sha: candidateTree, truncated: false, tree: entries };
        const comparison = {
          status: 'ahead', base_commit: { sha: base }, merge_base_commit: { sha: base },
          ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: head }],
          files: profile.candidatePaths.map(filename => ({ filename, status: (profile.baselinePaths ?? profile.paths).includes(filename) ? 'modified' : 'added' })),
        };
        github[comparePath] = comparison;
        const radius = { repo: physicalRepo, scope, base_revision: base, head_revision: head,
          changed_files: [], capability_ids: [nodeKey] };
        expect((await post('/map/radius', radius, 200)).changed_files).toEqual(profile.candidatePaths);
        if (name === 'release storage') {
          const drifted = '3'.repeat(40);
          github[comparePath.replace(head, drifted)] = { ...comparison, commits: [{ sha: drifted }] };
          github[`${repoApi}/git/commits/${drifted}`] = { sha: drifted, tree: { sha: candidateTree } };
          expect((await post('/map/radius', { ...radius, head_revision: drifted }, 409)).code)
            .toBe('canvas_storage_candidate_assertion_mismatch');
          github[candidateTreePath].tree = entries.map(entry => entry.path === 'Dockerfile'
            ? { ...entry, sha: '5'.repeat(40) } : entry);
          expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
          github[candidateTreePath].tree = entries;
        }
        if (name === 'fifteen mashup slots') {
          expect(registered.source.required_assertions[0]).toMatchObject({
            covers_capability_ids: ['batch_mashup'],
            command: 'bun test apps/server/src/utils/plugins/trustedNodeInitialization.test.ts --test-name-pattern=groups',
          });
          expect((await post('/map/radius', { ...radius, capability_ids: [CANVAS_STORAGE_NODE] }, 400)).code)
            .toBe('map_radius_input_invalid');
        }
        const diff = { head_revision: head, changed_files: profile.candidatePaths, repo: registry };
        expect((await post(`${contractPath}/diff-evaluate`, diff, 200)).gate).toBe('pass');
        expect((await post('/map/radius', { ...radius, scope: CANVAS_STORAGE_SCOPE }, 409)).code)
          .toBe('canvas_source_revision_mismatch');
        const candidateCommitPath = `${repoApi}/git/commits/${head}`;
        github[candidateCommitPath].tree.sha = '5'.repeat(40);
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        github[candidateCommitPath].tree.sha = candidateTree;
        github[candidateTreePath].tree = entries.map((entry, index) => index === 0 ? { ...entry, sha: '5'.repeat(40) } : entry);
        expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        if (approval.candidate_test) {
          github[candidateTreePath].tree = entries.map(entry => entry.path === profile.candidateTestPath
            ? { ...entry, sha: workflowSha } : entry);
          expect((await post('/map/radius', radius, 409)).code).toBe('canvas_storage_candidate_assertion_mismatch');
        }
        github[candidateTreePath].tree = entries;
        github[comparePath] = { ...comparison, files: [...comparison.files, { filename: 'apps/server/src/other.js', status: 'added' }] };
        expect((await post('/map/radius', radius, 409)).code).toBe('impact_anchor_missing');
        if (nodeKey === 'canvas_live_capacity') {
          for (const priorKey of [CANVAS_STORAGE_NODE, 'batch_mashup']) {
            expect((await post('/map/radius', { ...radius, capability_ids: [priorKey] }, 400)).code)
              .toBe('map_radius_input_invalid');
          }
        }
        if (name === 'live capacity hotfix v2') {
          const previousCapacity = prior.find(item => item.scope_key === 'toonflow-live-capacity');
          expect(previousCapacity.required_assertions[0].journey_step_link_id)
            .not.toBe(registered.source.required_assertions[0].journey_step_link_id);
          expect((await post('/map/radius', { ...radius, scope: 'toonflow-live-capacity' }, 409)).code)
            .toBe('canvas_source_revision_mismatch');
        }
        if (name === 'mashup output actions') {
          expect(registered.source.required_assertions[0]).toMatchObject({
            covers_capability_ids: [CANVAS_STORAGE_NODE],
            command: 'bun test apps/server/src/utils/plugins/trustedNodeInitialization.test.ts --test-name-pattern=authorized',
          });
          await verifyOutputSuccessor({ db, post, fixture, profile, comparison, radius, diff, contractPath, registered, sourcePath, payload, entries, head });
          await db().query('UPDATE activity_cells SET assertion_source_commit=$2 WHERE id=$1',
            [prior[1].required_assertions[0].journey_step_link_id, 'e'.repeat(40)]);
          expect((await post('/map/radius', priorInputs[1], 409)).code).toBe('canvas_storage_source_unavailable');
        }
      } finally {
        configureScoped(scope, null);
        for (const priorScope of priorScopes.keys()) configureScoped(priorScope, null);
        configure(null);
      }
      priorScopes.set(scope, fixture);
    });
  });
}
