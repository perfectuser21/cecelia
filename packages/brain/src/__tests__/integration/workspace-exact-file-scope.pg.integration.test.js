import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { locateWorkspaceFileScope } from '../../lib/workspace-exact-file-scope.js';
import { createDebt02MigrationFixture } from '../helpers/debt-02-scratch.js';

const workspace = 'zenithjoy-workspace';
const manifest = randomUUID();
const projection = randomUUID();
const decision = randomUUID();
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = hash(manifest);
let fixture;

beforeEach(async () => {
  fixture = await createDebt02MigrationFixture(`
    CREATE TABLE decisions(id uuid PRIMARY KEY);
    CREATE TABLE schema_version(version text PRIMARY KEY, description text, applied_at timestamptz);
  `, ['402_map_manifest_versions.sql', '405_map_projection_core.sql', '407_map_scope_repositories.sql']);
  const { pool } = fixture;
  await pool.query('INSERT INTO decisions VALUES ($1)', [decision]);
  await pool.query(`INSERT INTO map_manifest_versions(id,scope_key,version,source_decision_id,manifest,digest)
    VALUES($1,$2,1,$3,$4,$5)`,
  [manifest, workspace, decision, { scope_key: workspace, source_decision_id: decision, schema_version: 1 }, digest]);
  await pool.query(`INSERT INTO map_projection_runs(id,scope_key,manifest_version_id,manifest_digest,
    fact_revisions,projector_version,projection_digest,status,activated_at)
    VALUES($1,$2,$3,$4,'{}','fixture-v1',$4,'active',NOW())`, [projection, workspace, manifest, digest]);
  await pool.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key)
    VALUES($1,$1,'legacy-ledger-v1')`, [workspace]);
});
afterEach(async () => { await fixture?.close(); });

async function addNode(key, attributes, type = 'capability') {
  await fixture.pool.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
    VALUES($1,$2,$3,$4,$4,$5)`, [projection, hash(key), type, key, attributes]);
}

async function locate(repo = workspace, file = 'AGENTS.md') {
  const client = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    return await locateWorkspaceFileScope(client, repo, file);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

it('要求真正已发布清单和唯一精确匹配，忽略前缀及非能力节点', async () => {
  await addNode('only_prefix', { path_prefixes: ['AGENTS'] });
  await addNode('wrong_type', { exact_paths: ['AGENTS.md'] }, 'feature');
  await addNode('draft_owner', { exact_paths: ['AGENTS.md'] });
  await expect(locate()).resolves.toBeNull();

  const { pool } = fixture;
  await pool.query("DELETE FROM map_projection_nodes WHERE node_key='draft_owner'");
  await pool.query("UPDATE map_manifest_versions SET status='active',activated_at=NOW() WHERE id=$1", [manifest]);
  await expect(locate()).resolves.toBeNull();
  await addNode('f1_dev_loop', { exact_paths: ['AGENTS.md'] });
  await expect(locate('perfectuser21/' + workspace)).resolves.toEqual({
    scope_key: workspace, node_key: 'f1_dev_loop', manifest_version_id: manifest, projection_run_id: projection,
  });
  await expect(locate(workspace, 'docs/AGENTS.md')).resolves.toBeNull();

  await addNode('second_owner', { exact_paths: ['AGENTS.md'] });
  await expect(locate()).resolves.toBeNull();
  await pool.query("DELETE FROM map_projection_nodes WHERE node_key='second_owner'");
});

it('在调用方提交前禁止并发更换地图与命中节点', async () => {
  await fixture.pool.query("UPDATE map_manifest_versions SET status='active',activated_at=NOW() WHERE id=$1", [manifest]);
  await addNode('f1_dev_loop', { exact_paths: ['AGENTS.md'] });
  const client = await fixture.pool.connect();
  const writer = await fixture.pool.connect();
  try {
    await client.query('BEGIN');
    expect((await locateWorkspaceFileScope(client, workspace, 'AGENTS.md'))?.node_key).toBe('f1_dev_loop');
    await writer.query("SET lock_timeout = '100ms'");
    const updates = [
      ['UPDATE map_scope_repositories SET adapter_config=adapter_config WHERE repo=$1', workspace],
      ['UPDATE map_manifest_versions SET status=status WHERE id=$1', manifest],
      ['UPDATE map_projection_runs SET status=status WHERE id=$1', projection],
      ['UPDATE map_projection_nodes SET attributes=attributes WHERE node_key=$1', 'f1_dev_loop'],
    ];
    for (const [sql, value] of updates) {
      await expect(writer.query(sql, [value])).rejects.toMatchObject({ code: '55P03' });
    }
    await client.query('COMMIT');
    for (const [sql, value] of updates) {
      expect((await writer.query(sql, [value])).rowCount).toBe(1);
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
    writer.release();
  }
});
