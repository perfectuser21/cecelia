import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import pool from '../../db.js';

export function verifyRegisteredFileIntake({ getClient, post, counts, app }) {
  describe('已登记物理仓的精确文件请求', () => {
    it.each([
      ['classroom-exam-platform', '.cursor/skills/verify-classroom/scripts/theory-drive.mjs', 'theory'],
      ['zenithjoy-skills', 'CHANGELOG.md', 'F1'],
      ['future-owned-repo', 'test/setup.js', 'testing'],
      ['cecelia', 'packages/brain/src/intent.js', 'F1'],
      ['new-config-repo', 'Dockerfile', 'build'],
    ])('从 %s 的正式地图证明唯一目标，保留写入权限边界', async (name, file, key) => {
      const client = getClient();
      const full = 'perfectuser21/' + name;
      const runId = randomUUID();
      const manifestId = randomUUID();
      const decisionId = randomUUID();
      const digest = randomUUID().replaceAll('-', '').repeat(2);
      const input = '在 GitHub 仓库 ' + full + '，请更新文件 ' + file + '。';
      await client.query('SAVEPOINT registered_scope');
      try {
        await client.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
          VALUES ($1,$1,'legacy-ledger-v1',$2) ON CONFLICT(scope_key,repo)
          DO UPDATE SET adapter_config=EXCLUDED.adapter_config`, [name, name === 'cecelia' ? { aliases: [full] } : { source_repo: full }]);
        await client.query("INSERT INTO decisions(id,category,topic,decision) VALUES($1,'testing','范围','登记')", [decisionId]);
        await client.query(`INSERT INTO map_manifest_versions(id,scope_key,version,source_decision_id,manifest,digest,status,activated_at)
          VALUES ($1,$2,1,$3,'{}',$4,'active',NOW())`, [manifestId, name, decisionId, digest]);
        await client.query(`INSERT INTO map_projection_runs(id,scope_key,manifest_version_id,manifest_digest,fact_revisions,
          projector_version,projection_digest,status,activated_at) VALUES ($1,$2,$3,$4,'{}','test-v1',$4,'active',NOW())`,
          [runId,name,manifestId,digest]);
        const addOwner = node => client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
          VALUES($1,$2,'capability',$3,'范围',$4)`, [runId,randomUUID().replaceAll('-', '').repeat(2),node,{exact_paths:[file]}]);
        await addOwner(key);
        const before = await counts();
        vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'registered-scope-test');
        const preview = body => post('create', {input:body,options:{createProject:false,createTasks:false}});
        const checkMissingScope = async text => {
          const { codingIntake } = (await preview(text)).body;
          expect(codingIntake).toMatchObject({status:'read_only',missingContext:expect.arrayContaining(['map_scope'])});
          expect(codingIntake.nextStep).toEqual({reason:'unique_file_scope_required'});
        };
        expect((await preview(input)).body.codingIntake).toMatchObject({status:'ready',repo:name,
          scopeEvidence:{file,nodeKey:key,manifestVersionId:manifestId,projectionRunId:runId}});
        expect((await preview(input.replace(file+'。',file+' 离线读取失败。'))).body.codingIntake?.status).toBe('ready');
        expect((await post('create',{input})).status).toBe(401);
        for (const target of [file+' 和 Dockerfile', file+' 与第二个文件', './'+file, '../'+file,
          file+' 与 README.md',file+'，然后修改其他设置', 'other/'+file]) {
          await checkMissingScope(input.replace(file,target));
        }
        const authorized = await request(app).post('/api/brain/intent/create').set('X-Internal-Token','registered-scope-test').send({input});
        expect(authorized.status).toBe(200);
        if (name === 'cecelia') {
          expect(authorized.body.codingIntake.status).toBe('accepted');
          const taskId = authorized.body.created.tasks[0].id;
          expect((await client.query('SELECT map_scope FROM work_routing_receipts WHERE task_id=$1',[taskId])).rows)
            .toEqual([{map_scope:[key]}]);
          expect((await client.query('SELECT description FROM tasks WHERE id=$1',[taskId])).rows).toEqual([{description:input}]);
          before.tasks += 1;
        } else {
          expect(authorized.body.codingIntake).toMatchObject({status:'read_only',missingContext:['repo_delegation']});
        }
        const connect = pool.connect;
        pool.connect = async () => {
          await client.query('UPDATE map_projection_nodes SET node_key=$2 WHERE run_id=$1', [runId, 'changed_after_preview']);
          return connect();
        };
        try {
          const changed = await request(app).post('/api/brain/intent/create').set('X-Internal-Token','registered-scope-test').send({input});
          expect(changed.body.codingIntake).toMatchObject({status:'read_only',missingContext:['map_scope']});
        } finally { pool.connect = connect; }
        const conflict = await preview(input.replace(file, file + ' 和 other-owner/' + name));
        expect(conflict.body.codingIntake).toMatchObject({status:'read_only'});
        await addOwner('another_owner');
        await checkMissingScope(input);
        expect(await counts()).toEqual(before);
      } finally {
        vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
        await client.query('ROLLBACK TO SAVEPOINT registered_scope');
        await client.query('RELEASE SAVEPOINT registered_scope');
      }
    });
  });
}
