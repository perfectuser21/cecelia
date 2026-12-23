import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect, vi } from 'vitest';
import pool from '../../db.js';

export async function seedWorkspaceScope(client, workspaceRepo, workspaceMapNode) {
  const decisionId = randomUUID();
  const manifestId = randomUUID();
  const runId = randomUUID();
  const digest = randomUUID().replaceAll('-', '').repeat(2);
  await client.query(`INSERT INTO decisions(id,category,topic,decision)
    VALUES($1,'testing','Workspace intake fixture','开发文档范围')`, [decisionId]);
  await client.query(`INSERT INTO map_manifest_versions(
    id,scope_key,version,source_decision_id,manifest,digest,status,activated_at
    ) VALUES($1,$2,1,$3,$4,$5,'active',NOW())`,
  [manifestId, workspaceRepo, decisionId, { schema_version: 1, scope_key: workspaceRepo }, digest]);
  await client.query(`INSERT INTO map_projection_runs(
    id,scope_key,manifest_version_id,manifest_digest,fact_revisions,
    projector_version,projection_digest,status,activated_at
    ) VALUES($1,$2,$3,$4,'{}','test-v1',$4,'active',NOW())`, [runId, workspaceRepo, manifestId, digest]);
  await client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name)
    VALUES($1,$2,'capability',$3,'开发文档')`, [runId, randomUUID().replaceAll('-', '').repeat(2), workspaceMapNode]);
  return runId;
}

export async function verifyWorkspaceFile({ client, app, post, counts, workspaceRepo: repo, workspaceMapNode }) {
  const file = 'apps/dashboard/src/App.tsx';
  const input = '在仓库 perfectuser21/zenithjoy-workspace 修改 apps/dashboard/src/App.tsx 的页面标题为订单管理';
  const before = await counts();
  const signed = (text = input) => request(app).post('/api/brain/intent/create')
    .set('X-Internal-Token', 'workspace-intake-fixture').send({ input: text });
  const connect = pool.connect;
  await client.query('SAVEPOINT workspace_file');
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'workspace-intake-fixture');
  try {
    const workspaceRun = await seedWorkspaceScope(client, repo, workspaceMapNode);
    const addOwner = key => client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
      VALUES($1,$2,'capability',$3,'订单管理',$4)`,
    [workspaceRun, randomUUID().replaceAll('-', '').repeat(2), key, { exact_paths: [file] }]);
    expect((await signed()).body.codingIntake.status).toBe('read_only');
    await addOwner('orders');
    const preview = await post('create', { input, options: { createTasks: false } });
    expect(preview.body.codingIntake).toMatchObject({ status: 'ready', repo,
      scopeEvidence: { file, nodeKey: 'orders', projectionRunId: workspaceRun, manifestVersionId: expect.any(String) } });
    for (const suffix of ['', '的页面标题为订单确认', ' 离线读取失败']) {
      const text = input.replace('的页面标题为订单管理', suffix);
      const response = await post('create', { input: text, options: { createTasks: false } });
      expect(response.body.codingIntake?.status, text).toBe('ready');
    }
    expect((await post('create', { input })).status).toBe(401);
    for (const text of [
      input.replace('perfectuser21/', ''), input.replace('修改', '等我确认后修改'),
      input.replace('为订单管理', '待审核后执行'), input.replace('为订单管理', '顺带调整设置页面'),
      input + '顺带调整设置页面', input + '待定', input + '接着优化首页', input + '待老板确认',
      ...['等待审批', '再调整设置', '等我拍板后动手', '等审核通过后执行', '暂不执行', '然后改登录页',
        '还有其他文件', '只分析原因'].map(suffix => input.replace('的页面标题为订单管理', ' ' + suffix)),
      ...['./' + file, '../' + file, '/' + file, file + ' 和 README.md', file + ' 与另一个文件',
        file + '，然后更新设置'].map(target => input.replace(file, target)),
    ]) {
      expect((await signed(text)).body.codingIntake?.status, text).toBe('read_only');
    }
    await client.query("UPDATE map_projection_runs SET status='superseded' WHERE id=$1", [workspaceRun]);
    expect((await signed()).body.codingIntake.status).toBe('read_only');
    await client.query("UPDATE map_projection_runs SET status='active' WHERE id=$1", [workspaceRun]);
    await client.query('SAVEPOINT wrong_repository');
    await client.query('UPDATE map_scope_repositories SET adapter_config=$2 WHERE repo=$1',
      [repo, { source_repo: 'other/' + repo, aliases: ['perfectuser21/' + repo] }]);
    expect((await signed()).body.codingIntake.status).toBe('read_only');
    await client.query('ROLLBACK TO SAVEPOINT wrong_repository');
    const rename = key => client.query('UPDATE map_projection_nodes SET node_key=$2 WHERE run_id=$1 AND attributes->\'exact_paths\' ? $3',
      [workspaceRun, key, file]);
    pool.connect = async () => {
      await rename('changed');
      return connect();
    };
    expect((await signed()).body.codingIntake).toMatchObject({ status: 'read_only', missingContext: ['map_scope'] });
    pool.connect = connect;
    await rename('orders');
    expect(await counts()).toEqual(before);
    const accepted = await signed();
    expect(accepted.body.codingIntake.status).toBe('accepted');
    const [task] = accepted.body.created.tasks;
    expect((await signed()).body.created.tasks[0].id).toBe(task.id);
    expect((await client.query('SELECT repo,map_scope FROM work_routing_receipts WHERE task_id=$1', [task.id])).rows)
      .toEqual([{ repo, map_scope: ['orders'] }]);
    await rename('changed');
    expect((await signed()).body.codingIntake.status).toBe('read_only');
    await addOwner('other');
    expect((await signed(input + '页')).body.codingIntake.status).toBe('read_only');
    expect(await counts()).toEqual({ ...before, tasks: before.tasks + 1 });
  } finally {
    pool.connect = connect;
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    await client.query('ROLLBACK TO SAVEPOINT workspace_file');
    await client.query('RELEASE SAVEPOINT workspace_file');
  }
}
