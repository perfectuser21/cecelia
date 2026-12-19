import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

const endpoint = '/implementation-ci/canvas-source';
const advancePath = endpoint + '/advance';
const historyPath = endpoint + '/transitions';
const legacyPath = endpoint + '/transition';
const v3 = 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8';
const v3Tree = 'd8c1c71fb5b94ec228b13dea92426d0973c149b2';
const vue = 'packages/nodes/mashupNode/src/index.vue';
const vueBlob = '3a05866fa5d3de01986be0162e909973a33e468b';
const outside = 'deploy/delivery/readme.md';

export function canvasSourceV3Cases(fixture, { firstAdvance, v2Slice, migratedTaskId, v1OnlyTaskId }) {
  describe('Canvas 固定 v3 与逐代历史', () => {
    const { registry, physicalRepo, base, node, assertionPath, comparisons, radiusPath, token, post } = fixture;
    const advance = {
      request_id: randomUUID(), expected: firstAdvance.target, target: { repo: physicalRepo, revision: v3, tree: v3Tree },
    };
    const v2 = advance.expected.revision;
    let db, taskId, oldHistory, oldTask, oldContract, nextTransition, nextSlice;
    const api = path => '/api/brain' + path;
    const contracts = id => `/tasks/${id}/impact-contract`;
    const migrate = id => `${endpoint}/tasks/${id}/migrate`;
    const radius = (base_revision, overrides) => ({
      repo: physicalRepo, scope: registry, base_revision, changed_files: [], capability_ids: [node], ...overrides,
    });
    async function get(path, status) {
      const response = await fixture.http().get(api(path)).set('X-Internal-Token', token).expect(status);
      fixture.record({ path, status, body: response.body });
      return response.body;
    }
    async function concurrent(path, body) {
      const results = await Promise.all([1, 2].map(() =>
        fixture.http().post(api(path)).set('X-Internal-Token', token).send(body)));
      fixture.record(...results.map(res => ({ path, status: res.status, body: res.body })));
      expect(results.map(res => res.status).sort(), JSON.stringify(results.map(res => res.body))).toEqual([200, 201]);
      const receipt = results.find(res => res.status === 201).body;
      expect(results.find(res => res.status === 200).body).toEqual({ ...receipt, replayed: true });
      return receipt;
    }
    async function sourceState() {
      const { rows: [row] } = await db.query(`
        SELECT s.source_version, s.source_revision, s.policy_sha256, reg.adapter_config, ar.source_commit,
               c.assertion_source_commit, c.assertion_revision,
               (SELECT jsonb_agg(m ORDER BY m.version) FROM map_manifest_versions m WHERE m.scope_key=$1) AS manifests,
               (SELECT jsonb_agg(p ORDER BY p.id) FROM map_projection_runs p WHERE p.scope_key=$1) AS projections,
               (SELECT jsonb_agg(h ORDER BY h.source_revision) FROM fact_snapshot_headers h WHERE h.repo=$1) AS snapshots,
               (SELECT jsonb_agg(t ORDER BY t.created_at) FROM canvas_batch_source_transitions t WHERE t.scope_key=$1) AS history
          FROM canvas_batch_source_slices s JOIN map_scope_repositories reg USING (scope_key,repo)
          JOIN workflow_activity_refs ar ON ar.id=s.activity_ref_id
          JOIN activity_cells c ON c.id=s.assertion_cell_id
         WHERE s.scope_key=$1`, [registry]);
      return row;
    }
    async function taskState() {
      const { rows: [row] } = await db.query(`
        SELECT t.claimed_by, t.claimed_at::text AS claim_epoch, t.status, t.executor_kind, t.payload,
               t.row_version, to_jsonb(l) AS lease,
               (SELECT jsonb_agg(r ORDER BY r.anchor_generation) FROM work_routing_receipts r WHERE r.task_id=t.id) AS receipts
          FROM tasks t LEFT JOIN task_leases l ON l.task_id=t.id WHERE t.id=$1`, [taskId]);
      return row;
    }
    function insertHistory(previous, current, requestId = randomUUID()) {
      return db.query(
        'INSERT INTO canvas_batch_source_transitions(request_id,scope_key,previous_binding,current_binding) VALUES($1,$2,$3,$4)',
        [requestId, registry, previous, current],
      );
    }

    beforeAll(async () => {
      fixture.resetImplementationCi();
      db = fixture.db();
      taskId = migratedTaskId();
      oldTask = await taskState();
      oldContract = await get(contracts(taskId), 200);
      oldHistory = await get(legacyPath, 200);
    });

    it('已有 v1→v2 边时仍核对 v3 精确身份和每个 Git 对象', async () => {
      await fixture.http().get(api(historyPath)).expect(401);
      await fixture.http().get(api(historyPath)).set('X-Internal-Token', token)
        .set('X-Tenant-Id', 'wrong-tenant').expect(400);
      expect(await get(historyPath, 200)).toEqual({ transitions: [oldHistory] });
      expect(oldHistory.previous_binding.policy_sha256).toBe('628124ff9d279d3dd6c39d22f87f3f22fda7301f40cc11ad4198f39fab537f09');
      expect(oldHistory.current_binding.policy_sha256).toBe('12f6dba3a0b03617f2f309e4857a83e4561b450a8f7701e258063a8330821719');
      for (const change of [
        { expected: firstAdvance.expected },
        { expected: { ...advance.expected, revision: v3 } },
        { target: { ...advance.target, revision: base } },
        { target: { ...advance.target, tree: advance.expected.tree } },
        { target: { ...advance.target, repo: 'other/zenithjoy-toonflow' } },
        { expected: advance.target, target: advance.expected },
      ]) expect((await post(advancePath, { ...advance, ...change }, 409)).error.code).toBe('canvas_source_policy_mismatch');
      expect((await post(advancePath, { ...advance, request_id: firstAdvance.request_id }, 409)).error.code)
        .toBe('canvas_source_transition_conflict');

      const badGit = [
        [(url, doc) => { if (url.endsWith('/commits/' + v3)) doc.tree.sha = advance.expected.tree; }, 'definition_source_invalid'],
        [(url, doc) => { if (url.endsWith('/commits/' + v3)) doc.parents = [{ sha: base }]; }, 'definition_source_invalid'],
        [(url, doc) => {
          if (url.includes('/trees/' + v3Tree)) doc.tree.find(entry => entry.path === vue).sha = 'd'.repeat(40);
        }, 'definition_source_invalid'],
        [(url, doc) => {
          if (url.includes('/trees/' + v3Tree)) doc.tree.find(entry => entry.path === assertionPath).sha = 'd'.repeat(40);
        }, 'definition_source_invalid'],
        [(url, doc) => {
          if (url.endsWith('/blobs/' + vueBlob)) doc.content = Buffer.alloc(doc.size, 65).toString('base64');
        }, 'definition_source_invalid'],
        [(url, doc) => {
          if (url.includes('/compare/')) doc.files.push({ filename: outside, status: 'modified' });
        }, 'canvas_source_baseline_diff_mismatch'],
      ];
      for (const [mutate, code] of badGit) {
        fixture.mutateGit(mutate);
        try {
          expect((await post(advancePath, advance, 422)).error.code).toBe(code);
        } finally {
          fixture.mutateGit(null);
        }
      }
      expect(await get(historyPath, 200)).toEqual({ transitions: [oldHistory] });
      expect((await post(radiusPath, radius(v2), 200)).manifest_digest).toBe(v2Slice().manifest_digest);
    });

    it('拒绝数据库断链与无效边，前滚末笔写入失败后保留完整 v2', async () => {
      await expect(insertHistory(oldHistory.previous_binding, { source_version: 3 })).rejects.toMatchObject({ code: '23514' });
      await expect(insertHistory({}, {})).rejects.toMatchObject({ code: '23514' });
      await expect(insertHistory({
        ...oldHistory.current_binding, source_revision: 'a'.repeat(40),
      }, { source_version: 3 })).rejects.toThrow('canvas_batch_source_transition_predecessor_required');
      const before = await sourceState();
      await db.query(`CREATE FUNCTION canvas_v3_reject_transition() RETURNS trigger LANGUAGE plpgsql
                      AS $$ BEGIN RAISE EXCEPTION 'fixture late source write failure'; END; $$;
                      CREATE TRIGGER canvas_v3_reject_transition BEFORE INSERT ON canvas_batch_source_transitions
                      FOR EACH ROW EXECUTE FUNCTION canvas_v3_reject_transition();`);
      try {
        expect((await post(advancePath, advance, 500)).error.code).toBe('IMPLEMENTATION_CI_INTERNAL_ERROR');
        const after = await sourceState();
        fixture.record({ v3_rollback_before: before, v3_rollback_after: after });
        expect(after).toEqual(before);
        expect(await taskState()).toEqual(oldTask);
      } finally {
        await db.query('DROP TRIGGER canvas_v3_reject_transition ON canvas_batch_source_transitions');
        await db.query('DROP FUNCTION canvas_v3_reject_transition()');
      }
    });

    it('接受已登记 v2 的固定 d099 源码前滚，并发请求只提交一条追加历史', async () => {
      ({ transition: nextTransition, slice: nextSlice } = await concurrent(advancePath, advance));
      expect(nextSlice).toMatchObject({
        source_version: 3, source_revision: v3, source_tree: v3Tree, assertion_revision: '3',
        assertion_source_commit: v3, fact_revisions: { [registry]: v3 },
        activity_id: v2Slice().activity_id, activity_ref_id: v2Slice().activity_ref_id,
        step_id: v2Slice().step_id, assertion_cell_id: v2Slice().assertion_cell_id,
        assertion_ref: v2Slice().assertion_ref,
      });
      expect(nextSlice.manifest.capabilities[0].exact_paths).toEqual(v2Slice().manifest.capabilities[0].exact_paths);
      expect(nextSlice.graph_edges).toEqual(v2Slice().graph_edges);
      expect(nextTransition).toMatchObject({ request_id: advance.request_id,
        previous_binding: v2Slice(), current_binding: nextSlice });
      expect(await get(legacyPath, 200)).toEqual(oldHistory);
      expect(await get(historyPath, 200)).toEqual({ transitions: [oldHistory, nextTransition] });
      expect((await post(advancePath, firstAdvance, 409)).error.code).toBe('canvas_source_transition_conflict');
      expect((await post(advancePath, { ...advance, request_id: randomUUID() }, 409)).error.code)
        .toBe('canvas_source_transition_conflict');
      await expect(insertHistory(nextTransition.previous_binding, nextTransition.current_binding))
        .rejects.toMatchObject({ code: '23505' });
      await expect(db.query('UPDATE canvas_batch_source_transitions SET request_id=$2 WHERE request_id=$1',
        [advance.request_id, randomUUID()])).rejects.toThrow('canvas_batch_source_transitions_append_only');
      const state = await sourceState();
      fixture.record({ v3_source_state: state });
      expect(state).toMatchObject({ source_version: 3, source_revision: v3, source_commit: v3,
        assertion_source_commit: v3, assertion_revision: '3',
        adapter_config: { source_repo: physicalRepo, source_revision: v3 },
        manifests: [{ status: 'superseded' }, { status: 'superseded' }, { status: 'active' }],
      });
      expect(await taskState()).toEqual(oldTask);
    });

    it('活跃入口采用 v3 Map 和断言，拒绝 v2 绑定及越界 diff', async () => {
      const response = await post(radiusPath, radius(v3), 200);
      expect(response).toMatchObject({ manifest_digest: nextSlice.manifest_digest, projection_digest: nextSlice.projection_digest,
        fact_revisions: { [physicalRepo]: v3 }, required_assertions: [{ journey_step_link_id: nextSlice.assertion_cell_id,
          assertion_revision: 3, command: `bun test ${assertionPath} --test-name-pattern=groups`, covers_capability_ids: [node] }],
      });
      expect((await post(radiusPath, radius(v2), 409)).code).toBe('canvas_source_revision_mismatch');
      for (const field of ['manifest_digest', 'projection_digest']) {
        expect((await post(radiusPath, radius(v3, { [field]: v2Slice()[field] }), 409)).code).toBe('canvas_source_digest_mismatch');
      }
      const inside = await post(radiusPath, radius(v3, { head_revision: comparisons.v3_in_scope.head }), 200);
      expect(inside.changed_files).toEqual([vue]);
      expect((await post(radiusPath, radius(v3, {
        head_revision: comparisons.v3_mixed.head, changed_files: [vue],
      }), 409)).code).toBe('impact_anchor_missing');
      const body = fixture.projectTaskBody();
      const fresh = await post(fixture.taskPath(), { ...body, payload: { ...body.payload, base_sha: v3 } }, 201);
      await post(`/tasks/${fresh.id}/claim`, { claimer: 'canvas-v3-fresh-owner' }, 200);
      expect((await post(contracts(fresh.id), fixture.contractBody({ base_revision: v3 }), 201)).base_revision).toBe(v3);
    });

    it('同一认领只能逐代 CAS，失败回滚且并发迁移保留两代旧收据', async () => {
      const migrationContext = id => get(`${endpoint}/tasks/${id}/migration-context`, 200);
      const params = context => ({
        request_id: randomUUID(), branch: context.branch, expected_claimer: context.claimed_by,
        expected_claim_epoch: context.claim_epoch, expected_receipt_id: context.routing_receipt_id,
      });
      const context = await migrationContext(taskId);
      expect(context).toMatchObject({ base_sha: v2, routing_receipt_id: oldTask.receipts[1].id });
      const previousRequest = oldTask.receipts[1].evidence.canvas_source_migration;
      const migration = params(context);
      const { rows: [{ wrong_epoch }] } = await db.query(
        "SELECT (claimed_at - interval '1 microsecond')::text AS wrong_epoch FROM tasks WHERE id=$1", [taskId],
      );
      for (const [overrides, code] of [
        [{ expected_claimer: 'other-owner' }, 'canvas_task_migration_claim_conflict'],
        [{ expected_claim_epoch: wrong_epoch }, 'canvas_task_migration_claim_conflict'],
        [{ expected_receipt_id: oldTask.receipts[0].id }, 'canvas_task_migration_receipt_conflict'],
        [{ request_id: previousRequest.request_id }, 'canvas_task_migration_receipt_conflict'],
      ]) expect((await post(migrate(taskId), { ...migration, ...overrides }, 409)).error.code).toBe(code);
      expect((await post(migrate(taskId), previousRequest, 409)).error.code).toBe('canvas_task_migration_receipt_conflict');
      const stranded = await migrationContext(v1OnlyTaskId());
      expect(stranded.base_sha).toBe(base);
      expect((await post(migrate(v1OnlyTaskId()), params(stranded), 409)).error.code).toBe('canvas_source_route_mismatch');
      expect((await post(contracts(taskId), fixture.contractBody({ base_revision: v3 }), 409)).reason)
        .toBe('canvas_source_route_mismatch');

      await db.query(`CREATE FUNCTION canvas_v3_reject_task_update() RETURNS trigger LANGUAGE plpgsql
                      AS $$ BEGIN RAISE EXCEPTION 'fixture late task update failure'; END; $$;
                      CREATE TRIGGER canvas_v3_reject_task_update BEFORE UPDATE ON tasks
                      FOR EACH ROW EXECUTE FUNCTION canvas_v3_reject_task_update();`);
      try {
        expect((await post(migrate(taskId), migration, 500)).error.code).toBe('IMPLEMENTATION_CI_INTERNAL_ERROR');
        expect(await taskState()).toEqual(oldTask);
      } finally {
        await db.query('DROP TRIGGER canvas_v3_reject_task_update ON tasks');
        await db.query('DROP FUNCTION canvas_v3_reject_task_update()');
      }

      const receipt = await concurrent(migrate(taskId), migration);
      const after = await taskState();
      fixture.record({ v3_task_before: oldTask, v3_task_after: after });
      expect(after).toEqual({ ...oldTask, row_version: after.row_version,
        payload: { ...oldTask.payload, base_sha: v3, routing_receipt_id: receipt.routing_receipt_id },
        receipts: [...oldTask.receipts, after.receipts[2]],
      });
      expect(Number(after.row_version)).toBe(Number(oldTask.row_version) + 1);
      expect(after.receipts[2]).toMatchObject({
        id: receipt.routing_receipt_id, anchor_generation: 3, supersedes_receipt_id: context.routing_receipt_id,
        evidence: { base_sha: v3, canvas_source_slice: nextSlice.policy_sha256, canvas_source_migration: migration },
      });
      expect((await post(migrate(taskId), previousRequest, 409)).error.code).toBe('canvas_task_migration_receipt_conflict');
      const request = fixture.contractBody({ base_revision: v3 });
      expect((await post(contracts(taskId), {
        ...request, required_assertions: oldContract.contract_body.required_assertions,
      }, 409)).reason).toBe('canvas_source_assertion_mismatch');
      const next = await post(contracts(taskId), request, 201);
      expect(next).toMatchObject({ base_revision: v3, supersedes_id: oldContract.id, manifest_digest: nextSlice.manifest_digest,
        contract_body: { required_assertions: [{ assertion_revision: 3 }] } });
      expect(await get(`/impact-contracts/${oldContract.id}`, 200)).toEqual({ ...oldContract, status: 'superseded' });
    });
  });
}
