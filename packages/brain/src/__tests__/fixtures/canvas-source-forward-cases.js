import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { canvasSourceV3Cases } from './canvas-source-v3-cases.js';
import { activateMapManifest, submitMapManifest } from '../../lib/map-manifest-store.js';

const newBase = '3d78ec80b2810be4bf32fb23e9279b3944066828';
const oldTree = 'f55557123a662f6bbc7f881a74ee388f77ecb07d';
const newTree = 'c40bcdc05083636501001ff0012d9b87285e7c9d';
const endpoint = '/implementation-ci/canvas-source';
const advancePath = endpoint + '/advance';
const historyPath = endpoint + '/transition';
const protectedPath = '.github/workflows/serverBuild.yml';
const changedPath = 'packages/nodes/mashupNode/src/index.vue';
const runner = 'canvas-existing-headed-owner';

async function waitForSqlLock(db, query) {
  const deadline = Date.now() + 2000;
  do {
    const { rowCount } = await db.query(
      `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1`,
      [query],
    );
    if (rowCount) return;
    await setTimeout(10);
  } while (Date.now() < deadline);
  throw new Error('未观察到预期的 PostgreSQL 锁等待');
}

export async function withoutCanvasGraphEdge(db, repo, path, verify) {
  const { rows } = await db.query(
    'DELETE FROM graph_edge_snapshots WHERE repo=$1 AND src_path=$2 RETURNING *', [repo, path],
  );
  try {
    await verify();
  } finally {
    for (const edge of rows) {
      await db.query('INSERT INTO graph_edge_snapshots SELECT * FROM jsonb_populate_record(NULL::graph_edge_snapshots,$1)', [edge]);
    }
  }
}

export function canvasSourceForwardCases(fixture) {
  describe('Canvas 固定来源前滚', () => {
    const { registry, physicalRepo, base, node, comparisons, radiusPath, regPath, registration } = fixture;
    const advance = {
      request_id: randomUUID(), expected: { repo: physicalRepo, revision: base, tree: oldTree },
      target: { repo: physicalRepo, revision: newBase, tree: newTree },
    };
    const sourceId = 'canvas-claim-migration-' + randomUUID();
    const originalBranch = 'cp-canvas-original-work';
    let db, oldSlice, newSlice, task, idle, v1Only, claim, oldContract;
    const intake = base_sha => ({
      source_id: sourceId, title: 'Canvas 迁移重入 ' + randomUUID(), task_type: 'dev', change_kind: 'capability_change',
      repo_hint: physicalRepo, map_scope_hint: [node], branch: originalBranch, base_sha,
      payload: { headed_manual: true },
    });
    const post = (...args) => fixture.post(...args);
    const contracts = id => `/tasks/${id}/impact-contract`;
    const migrate = id => `${endpoint}/tasks/${id}/migrate`;
    const claimPath = id => `/tasks/${id}/claim`;
    const radius = overrides => ({
      repo: physicalRepo, scope: registry, base_revision: newBase, changed_files: [], capability_ids: [node], ...overrides,
    });
    const taskRequest = baseSha => ({
      ...fixture.projectTaskBody(),
      payload: { ...fixture.projectTaskBody().payload, base_sha: baseSha },
    });
    const contract = baseRevision => fixture.contractBody({ base_revision: baseRevision });
    const readClaim = async id => (await db.query(
      'SELECT id, claimed_by, claimed_at, executor_kind, status, payload FROM tasks WHERE id=$1', [id],
    )).rows[0];
    const readLease = async id => (await db.query('SELECT * FROM task_leases WHERE task_id=$1', [id])).rows[0];
    const migration = () => ({
      request_id: randomUUID(), expected_claimer: runner, expected_claim_epoch: claim.claim_epoch,
      expected_receipt_id: task.payload.routing_receipt_id, branch: originalBranch,
    });

    beforeAll(async () => {
      db = fixture.db();
      oldSlice = await fixture.initialSlice();
      task = await post('/tasks', intake(base), 201);
      claim = await post(claimPath(task.id), { claimer: runner, start: true, lease_seconds: 3600 }, 200);
      idle = await post(fixture.taskPath(), taskRequest(base), 201);
      v1Only = await post(fixture.taskPath(), taskRequest(base), 201);
      await post(claimPath(v1Only.id), { claimer: runner, start: true, lease_seconds: 3600 }, 200);
      oldContract = await post(contracts(task.id), contract(base), 201);
    });

    it('拒绝越权、伪造前驱和目标，初始登记不能直接装载 v2', async () => {
      await fixture.http().post('/api/brain' + advancePath).send(advance).expect(401);
      await fixture.http().get('/api/brain' + historyPath).expect(401);
      await fixture.http().post('/api/brain' + advancePath).set('X-Internal-Token', fixture.token)
        .set('X-Tenant-Id', 'wrong-tenant').send(advance).expect(400);
      await fixture.http().get('/api/brain' + historyPath).set('X-Internal-Token', fixture.token).expect(404);
      const empty = await fixture.http().get('/api/brain' + historyPath + 's').set('X-Internal-Token', fixture.token).expect(200);
      expect(empty.body).toEqual({ transitions: [] });
      for (const [side, field, value] of [
        ['expected', 'repo', 'other/zenithjoy-toonflow'],
        ['expected', 'revision', newBase],
        ['expected', 'tree', newTree],
        ['target', 'repo', 'other/zenithjoy-toonflow'],
        ['target', 'revision', base],
        ['target', 'tree', oldTree],
      ]) {
        const invalid = { ...advance, [side]: { ...advance[side], [field]: value } };
        expect((await post(advancePath, invalid, 409)).error.code).toBe('canvas_source_policy_mismatch');
      }
      expect((await post(regPath, {
        ...registration, adapter_config: { ...registration.adapter_config, source_revision: newBase },
      }, 409)).error.code).toBe('canvas_source_policy_mismatch');
      expect((await post(fixture.taskPath(), taskRequest(newBase), 500)).details).toBe('canvas_source_revision_mismatch');
      expect((await post(migrate(task.id), migration(), 409)).error.code).toBe('canvas_task_migration_source_not_advanced');
      expect((await post(radiusPath, radius({ base_revision: base }), 200)).freshness.mapper_revision).toBe(base);
    });

    it('拒绝 Git 对象的错树、错前驱、受保护 blob 和四条路径以外的基线变更', async () => {
      const mutations = [
        [(url, body) => { if (url.endsWith('/commits/' + newBase)) body.tree.sha = oldTree; }, 'definition_source_invalid'],
        [(url, body) => { if (url.endsWith('/commits/' + newBase)) body.parents = [{ sha: newBase }]; }, 'definition_source_invalid'],
        [(url, body) => {
          if (url.includes('/trees/' + newTree)) body.tree.find(entry => entry.path === protectedPath).sha = 'd'.repeat(40);
        }, 'definition_source_invalid'],
        [(url, body) => {
          if (url.includes('/compare/')) body.files.push({ filename: changedPath, status: 'modified' });
        }, 'canvas_source_baseline_diff_mismatch'],
      ];
      for (const [mutate, code] of mutations) {
        fixture.mutateGit(mutate);
        try {
          expect((await post(advancePath, advance, 422)).error.code).toBe(code);
        } finally {
          fixture.mutateGit(null);
        }
      }
      expect((await post(radiusPath, radius({ base_revision: base }), 200)).manifest_digest).toBe(oldSlice.manifest_digest);
    });

    it('前滚后的最后一笔写入失败时，登记、图、Map、断言和已有认领一起回滚', async () => {
      await db.query(`CREATE FUNCTION canvas_test_reject_transition() RETURNS trigger LANGUAGE plpgsql
                     AS $$ BEGIN RAISE EXCEPTION 'fixture late write failure'; END; $$;
                     CREATE TRIGGER canvas_test_reject_transition BEFORE INSERT ON canvas_batch_source_transitions
                     FOR EACH ROW EXECUTE FUNCTION canvas_test_reject_transition();`);
      try {
        expect((await post(advancePath, advance, 500)).error.code).toBe('IMPLEMENTATION_CI_INTERNAL_ERROR');
        const { rows: [row] } = await db.query(`
          SELECT s.source_revision, reg.adapter_config, c.assertion_source_commit, h.source_revision AS graph,
                 (SELECT count(*)::int FROM map_manifest_versions WHERE scope_key=$1) AS manifests,
                 (SELECT count(*)::int FROM graph_snapshot_versions WHERE repo=$1) AS snapshots,
                 (SELECT count(*)::int FROM canvas_batch_source_transitions) AS transitions
            FROM canvas_batch_source_slices s JOIN map_scope_repositories reg USING (scope_key,repo)
            JOIN activity_cells c ON c.id=s.assertion_cell_id
            JOIN fact_snapshot_headers h ON h.repo=s.repo AND h.kind='graph'
           WHERE s.scope_key=$1`, [registry]);
        expect(row).toEqual({
          source_revision: base, adapter_config: registration.adapter_config,
          assertion_source_commit: base, graph: base, manifests: 1, snapshots: 1, transitions: 0,
        });
        expect((await readClaim(task.id)).claimed_by).toBe(runner);
        expect((await post(radiusPath, radius({ base_revision: base }), 200)).manifest_digest).toBe(oldSlice.manifest_digest);
      } finally {
        await db.query('DROP TRIGGER canvas_test_reject_transition ON canvas_batch_source_transitions');
        await db.query('DROP FUNCTION canvas_test_reject_transition()');
      }
    });

    it('两个并发完整请求只提交一次前滚，并保留相同的 Activity、Step 和断言格子', async () => {
      const prior = await readClaim(task.id);
      const lease = await readLease(task.id);
      const lock = await db.connect();
      let requests, rebuild;
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT scope_key FROM canvas_batch_source_slices WHERE scope_key=$1 FOR SHARE', [registry]);
        requests = Promise.all([1, 2].map(() => fixture.http().post('/api/brain' + advancePath)
          .set('X-Internal-Token', fixture.token).send(advance)));
        await waitForSqlLock(db, 'SELECT scope_key FROM canvas_batch_source_slices%FOR UPDATE');
        rebuild = fixture.http().post('/api/brain/map/rebuild').set('X-Internal-Token', fixture.token)
          .send({ scope_key: registry }).then(result => result);
        await waitForSqlLock(db, 'SELECT pg_advisory_xact_lock(hashtext($1%');
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      const responses = await requests;
      expect((await rebuild).status).toBe(200);
      fixture.record(...responses.map(res => ({ path: advancePath, status: res.status, body: res.body })));
      expect(responses.map(res => res.status).sort(), JSON.stringify(responses.map(res => res.body))).toEqual([200, 201]);
      const created = responses.find(res => res.status === 201).body;
      const replay = responses.find(res => res.status === 200).body;
      newSlice = created.slice;
      expect(replay).toEqual({ ...created, replayed: true });
      expect(created.transition).toMatchObject({ request_id: advance.request_id, previous_binding: oldSlice, current_binding: newSlice });
      expect(newSlice).toMatchObject({
        scope_key: registry, source_version: 2, source_repo: physicalRepo, source_revision: newBase,
        source_tree: newTree, assertion_revision: '2', assertion_source_commit: newBase,
        activity_id: oldSlice.activity_id, activity_ref_id: oldSlice.activity_ref_id, step_id: oldSlice.step_id,
        assertion_cell_id: oldSlice.assertion_cell_id, assertion_ref: oldSlice.assertion_ref,
        fact_revisions: { [registry]: newBase },
      });
      for (const field of ['policy_sha256', 'manifest_digest', 'manifest_version_id', 'projection_digest']) {
        expect(newSlice[field]).not.toBe(oldSlice[field]);
      }
      expect(await readClaim(task.id)).toEqual(prior);
      expect(await readLease(task.id)).toEqual(lease);
      expect(await readClaim(idle.id)).toMatchObject({ claimed_by: null, payload: { base_sha: base } });
      const history = await fixture.http().get('/api/brain' + historyPath).set('X-Internal-Token', fixture.token).expect(200);
      fixture.record({ path: historyPath, status: history.status, body: history.body });
      expect(history.body).toEqual(created.transition);
      await expect(db.query('DELETE FROM canvas_batch_source_transitions WHERE request_id=$1', [advance.request_id]))
        .rejects.toThrow('canvas_batch_source_transitions_append_only');
      const { rows } = await db.query('SELECT status FROM map_manifest_versions WHERE scope_key=$1 ORDER BY version', [registry]);
      expect(rows).toEqual([{ status: 'superseded' }, { status: 'active' }]);
      expect((await post(advancePath, { ...advance, request_id: randomUUID() }, 409)).error.code).toBe('canvas_source_transition_conflict');
      expect((await post(regPath, registration, 409)).error.code).toBe('canvas_source_revision_mismatch');
    });

    it('v2 仅接受新基线准入与 Map 绑定，按全量 Git diff 拒绝越界候选', async () => {
      const identified = await post(radiusPath, radius(), 200);
      expect(identified).toMatchObject({
        manifest_digest: newSlice.manifest_digest, projection_digest: newSlice.projection_digest,
        freshness: { status: 'fresh', mapper_revision: newBase },
        required_assertions: [{ journey_step_link_id: oldSlice.assertion_cell_id, assertion_revision: 2,
          command: `bun test ${fixture.assertionPath} --test-name-pattern=groups`, covers_capability_ids: [node] }],
      });
      expect((await post(radiusPath, radius({ base_revision: base }), 409)).code).toBe('canvas_source_revision_mismatch');
      expect((await post(radiusPath, radius({ projection_digest: oldSlice.projection_digest }), 409)).code).toBe('canvas_source_digest_mismatch');
      expect((await post(radiusPath, radius({ manifest_digest: oldSlice.manifest_digest }), 409)).code).toBe('canvas_source_digest_mismatch');
      const inside = await post(radiusPath, radius({ head_revision: comparisons.v2_in_scope.head }), 200);
      expect(inside.changed_files).toEqual([changedPath]);
      expect((await post(radiusPath, radius({
        head_revision: comparisons.v2_mixed.head, changed_files: [changedPath],
      }), 409)).code).toBe('impact_anchor_missing');
      expect((await post(fixture.taskPath(), taskRequest(base), 500)).details).toBe('canvas_source_revision_mismatch');
      expect((await post(claimPath(idle.id), { claimer: 'received-after-advance' }, 409)).error).toBe('canvas_source_route_mismatch');
      for (const prefix of ['', '/engine-status']) {
        await fixture.http().patch(`/api/brain${prefix}/tasks/${idle.id}`).set('X-Internal-Token', fixture.token)
          .send({ status: 'in_progress' }).expect(409);
      }
      expect(await readClaim(idle.id)).toMatchObject({ status: 'queued', claimed_by: null, payload: { base_sha: base } });
      const newTask = await post(fixture.taskPath(), taskRequest(newBase), 201);
      await post(claimPath(newTask.id), { claimer: 'canvas-new-source' }, 200);
      expect((await post(contracts(newTask.id), contract(newBase), 201)).base_revision).toBe(newBase);
    });

    it('并发同标题唯一键冲突读回其他 scope 的任务时拒绝 Canvas 去重', async () => {
      const title = 'Canvas 同标题交叉竞争 ' + randomUUID();
      await db.query(`
        CREATE FUNCTION canvas_test_lock_intake() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.payload->>'repo' = 'zenithjoy-toonflow' THEN PERFORM pg_advisory_xact_lock(hashtext('canvas-test-intake')); END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER canvas_test_lock_intake BEFORE INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION canvas_test_lock_intake();
      `);
      const blocker = await db.connect();
      let pending;
      try {
        await blocker.query('BEGIN');
        await blocker.query("SELECT pg_advisory_xact_lock(hashtext('canvas-test-intake'))");
        pending = fixture.http().post('/api/brain/tasks').set('X-Internal-Token', fixture.token)
          .send({ ...intake(newBase), source_id: randomUUID(), title }).then(result => result);
        await waitForSqlLock(db, '%INSERT INTO tasks (%');
        await post('/tasks', { task_type: 'talk', title }, 201);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      try {
        const denied = await pending;
        fixture.record({ path: '/tasks', status: denied.status, body: denied.body });
        expect(denied.status).toBe(409);
        expect(denied.body.reason_code).toBe('canvas_source_route_mismatch');
        const { rowCount } = await db.query('SELECT id FROM tasks WHERE title=$1', [title]);
        expect(rowCount).toBe(1);
      } finally {
        await db.query('DROP TRIGGER canvas_test_lock_intake ON tasks');
        await db.query('DROP FUNCTION canvas_test_lock_intake()');
      }
    });

    it('拒绝错误的认领人、认领纪元、收据，显式迁移后保留原分支、认领和历史合同', async () => {
      const request = migration();
      const before = await readClaim(task.id);
      const lease = await readLease(task.id);
      for (const [override, code] of [
        [{ expected_claimer: 'another-runner' }, 'canvas_task_migration_claim_conflict'],
        [{ expected_claim_epoch: '2025-01-01T00:00:00Z' }, 'canvas_task_migration_claim_conflict'],
        [{ expected_receipt_id: randomUUID() }, 'canvas_task_migration_receipt_conflict'],
      ]) expect((await post(migrate(task.id), { ...request, ...override }, 409)).error.code).toBe(code);
      const contextPath = `/api/brain${endpoint}/tasks/${task.id}/migration-context`;
      await fixture.http().get(contextPath).expect(401);
      const context = await fixture.http().get(contextPath).set('X-Internal-Token', fixture.token).expect(200);
      expect(context.body).toMatchObject({
        task_id: task.id, claimed_by: runner, claim_epoch: claim.claim_epoch,
        routing_receipt_id: task.payload.routing_receipt_id, base_sha: base, branch: originalBranch,
      });
      request.expected_claim_epoch = context.body.claim_epoch;
      expect(await readClaim(task.id)).toEqual(before);
      expect((await post(contracts(task.id), contract(newBase), 409)).reason).toBe('canvas_source_route_mismatch');
      await fixture.http().get('/api/brain' + contracts(task.id)).expect(409);
      expect((await post(contracts(task.id) + '/diff-evaluate', {
        head_revision: comparisons.v2_in_scope.head, changed_files: [changedPath],
      }, 503)).reason).toBe('canvas_source_route_mismatch');

      const results = await Promise.all([1, 2].map(() => fixture.http().post('/api/brain' + migrate(task.id))
        .set('X-Internal-Token', fixture.token).send(request)));
      fixture.record(...results.map(res => ({ path: migrate(task.id), status: res.status, body: res.body })));
      expect(results.map(res => res.status).sort(), JSON.stringify(results.map(res => res.body))).toEqual([200, 201]);
      const receipt = results.find(res => res.status === 201).body;
      expect(results.find(res => res.status === 200).body).toEqual({ ...receipt, replayed: true });
      expect(await readClaim(task.id)).toEqual({
        ...before, payload: { ...before.payload, base_sha: newBase, branch: request.branch, routing_receipt_id: receipt.routing_receipt_id },
      });
      expect(await readLease(task.id)).toEqual(lease);
      const newRetry = await post('/tasks', intake(newBase), 201);
      expect(newRetry).toMatchObject({
        id: task.id, payload: { routing_receipt_id: receipt.routing_receipt_id, branch: originalBranch, base_sha: newBase },
      });
      expect((await post('/tasks', intake(base), 409)).reason_code).toBe('canvas_source_revision_mismatch');
      const sameTitle = baseSha => ({ ...intake(baseSha), title: task.title });
      expect((await post('/tasks', sameTitle(base), 409)).reason_code).toBe('canvas_source_revision_mismatch');
      expect((await readClaim(task.id)).payload.recurrence_requests).toBeUndefined();
      expect((await post('/tasks', sameTitle(newBase), 200)).id).toBe(task.id);
      expect((await readClaim(idle.id)).payload.base_sha).toBe(base);
      const { rows: ledger } = await db.query(
        'SELECT id, supersedes_receipt_id, anchor_generation, evidence FROM work_routing_receipts WHERE task_id=$1 ORDER BY anchor_generation', [task.id],
      );
      expect(ledger).toMatchObject([
        { id: request.expected_receipt_id, supersedes_receipt_id: null,
          evidence: { base_sha: base, canvas_source_slice: oldSlice.policy_sha256 } },
        { id: receipt.routing_receipt_id, supersedes_receipt_id: request.expected_receipt_id, anchor_generation: 2,
          evidence: { base_sha: newBase, canvas_source_slice: newSlice.policy_sha256, canvas_source_migration: request } },
      ]);
      expect((await post(contracts(task.id), contract(base), 409)).reason).toBe('canvas_source_route_mismatch');
      for (const proof of [
        { fact_revisions: { [physicalRepo]: base } },
        { freshness_evidence: { status: 'fresh', mapper_revision: base } },
      ]) expect((await post(contracts(task.id), { ...contract(newBase), ...proof }, 409)).reason)
        .toBe('canvas_source_revision_mismatch');
      expect((await post(contracts(task.id), {
        ...contract(newBase), required_assertions: oldContract.contract_body.required_assertions,
      }, 409)).reason).toBe('canvas_source_assertion_mismatch');
      const next = await post(contracts(task.id), contract(newBase), 201);
      expect(next).toMatchObject({
        base_revision: newBase, supersedes_id: oldContract.id, manifest_digest: newSlice.manifest_digest,
        contract_body: { required_assertions: [{ assertion_revision: 2 }] },
      });
      expect((await post(contracts(task.id), {
        ...contract(newBase), required_assertions: next.contract_body.required_assertions,
      }, 200)).id).toBe(next.id);
      const old = await fixture.http().get(`/api/brain/impact-contracts/${oldContract.id}`).expect(200);
      expect(old.body).toEqual({ ...oldContract, status: 'superseded' });
      const diffGate = contracts(task.id) + '/diff-evaluate';
      expect((await post(diffGate, {
        head_revision: comparisons.v2_in_scope.head, changed_files: [changedPath], repo: registry,
      }, 200)).gate).toBe('pass');
      await post(diffGate, { head_revision: comparisons.v2_mixed.head, changed_files: [changedPath] }, 503);
    });

    it('未登记可信素材策略时拒绝素材来源登记和影响评估', async () => {
      const registryPath = '/implementation-ci/canvas-storage/source';
      await fixture.http().post('/api/brain' + registryPath).send({}).expect(401);
      expect((await post(registryPath, {}, 409)).error.code).toBe('canvas_storage_policy_unavailable');
      expect((await post(radiusPath, radius({ scope: 'toonflow-canvas-storage', capability_ids: ['canvas_materials'] }), 409)).code)
        .toBe('canvas_storage_policy_unavailable');
      expect((await post(radiusPath, radius(), 200)).manifest_digest).toBe(newSlice.manifest_digest);
    });

    it('新增画布横切能力后，批量混剪继续使用原验收证据，修改原范围则拒绝', async ({ onTestFinished }) => {
      db = await fixture.forkDatabase();
      onTestFinished(async () => {
        db = await fixture.restoreDatabase();
        expect((await post(radiusPath, radius(), 200)).manifest_digest).toBe(newSlice.manifest_digest);
      });
      const active = (await db.query(
        "SELECT manifest FROM map_manifest_versions WHERE scope_key=$1 AND status='active'", [registry],
      )).rows[0].manifest;
      const decision = randomUUID();
      await db.query("INSERT INTO decisions(id,topic,status) VALUES($1,'画布素材管理 fixture','active')", [decision]);
      const additive = {
        ...active, source_decision_id: decision,
        crosscut_pool: [...active.crosscut_pool, { key: 'canvas_materials', name: '画布素材管理', serves: [node] }],
      };
      const publish = async manifest => {
        const { manifest_version: draft } = await submitMapManifest(db, manifest);
        await activateMapManifest(db, draft.id);
      };
      const before = await readClaim(task.id);
      const contractPath = `/api/brain${contracts(task.id)}`;
      const existingContract = await fixture.http().get(contractPath).expect(200);
      await publish(additive);
      const result = await post(radiusPath, radius(), 200);
      expect(result).toMatchObject({
        manifest_digest: newSlice.manifest_digest, projection_digest: newSlice.projection_digest,
        affected_nodes: [{ capability_id: node }],
        required_assertions: [{ journey_step_link_id: newSlice.assertion_cell_id, assertion_revision: 2 }],
      });
      expect((await post('/tasks', intake(newBase), 201)).payload.routing_receipt_id).toBe(before.payload.routing_receipt_id);
      expect(await readClaim(task.id)).toEqual(before);
      expect((await fixture.http().get(contractPath).expect(200)).body).toEqual(existingContract.body);
      expect((await post(advancePath, advance, 200)).slice).toEqual(newSlice);
      await publish({
        ...additive,
        capabilities: additive.capabilities.map(item => ({ ...item, exact_paths: [...item.exact_paths, 'unrelated.js'] })),
      });
      expect((await post(radiusPath, radius(), 409)).code).toBe('canvas_source_slice_unavailable');
    });

    canvasSourceV3Cases(fixture, {
      firstAdvance: advance,
      v2Slice: () => newSlice,
      migratedTaskId: () => task.id,
      v1OnlyTaskId: () => v1Only.id,
    });
  });
}
