import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';

const connectionString = process.env.TEST_DATABASE_URL;
const database = connectionString ? new URL(connectionString).pathname.slice(1) : DB_DEFAULTS.database;
if (!/_(scratch|test)$/.test(database)) throw new Error('必须使用独立的 PostgreSQL scratch/test 库');

const productionMac = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1';
const legacyRepo = 'perfectuser21/cecelia';
const productRepo = 'perfectuser21/zenithjoy-toonflow';
const expectedProfiles = ['managed-coding-toonflow', 'managed-coding-toonflow-qa'];
const migration = new URL('../../../migrations/567_toonflow_managed_coding_grants.sql', import.meta.url);
const rollback = new URL('../../../migrations/rollback/567_toonflow_managed_coding_grants.down.sql', import.meta.url);
let client;
let schema;

beforeEach(async () => {
  client = new pg.Client(connectionString ? { connectionString } : DB_DEFAULTS);
  await client.connect();
  schema = 'toonflow_grants_' + randomUUID().replaceAll('-', '');
  await client.query(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, public;
    CREATE TABLE system_registry(id UUID PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE tasks(id UUID PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE schema_version(version TEXT PRIMARY KEY, description TEXT, applied_at TIMESTAMPTZ);`);
  for (const file of ['501_capacity_reservations.sql', '503_execution_directory.sql']) {
    await client.query(readFileSync(new URL('../../../migrations/' + file, import.meta.url), 'utf8'));
  }
});

afterEach(async () => {
  if (!client) return;
  try {
    await client.query('ROLLBACK');
    if (schema) await client.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  } finally {
    await client.end();
  }
});

async function createNode({
  machineId = productionMac, canonical = 'us-mac-m4', type = 'machine',
  registryState = 'active', platform = 'darwin', versionState = 'active',
} = {}) {
  const old = randomUUID();
  const current = randomUUID();
  await client.query('INSERT INTO system_registry VALUES ($1, $2, $3)', [machineId, type, registryState]);
  await client.query('INSERT INTO execution_nodes (machine_registry_id, canonical_id) VALUES ($1, $2)', [machineId, canonical]);
  await client.query(`INSERT INTO execution_node_versions
      (id, machine_registry_id, revision, identity_mode, worker_id, platform, endpoints, profile, config_hash, state)
    VALUES ($1, $3, 1, 'legacy-v1', $4, $5, '{}', '{}', 'old', 'active'),
           ($2, $3, 2, 'legacy-v1', $4, $5, '{}', '{}', 'current', $6)`,
  [old, current, machineId, canonical, platform, versionState]);
  await client.query('UPDATE execution_nodes SET current_version_id = $1 WHERE machine_registry_id = $2', [current, machineId]);
  return { old, current };
}

async function createGrant(version, {
  surface = 'harness', provider = 'codex', account = 'team6', scope = [legacyRepo],
  profile = 'managed-coding', provenance = 'fixture', state = 'active', expiresAt = null, evidenceTask = null,
} = {}) {
  if (evidenceTask) await client.query("INSERT INTO tasks VALUES ($1, 'completed') ON CONFLICT DO NOTHING", [evidenceTask]);
  const result = await client.query(`INSERT INTO execution_grants
      (node_version_id, surface, provider, account_id, repo_scope, profile_id, provenance, state, expires_at, evidence_task_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
  [version, surface, provider, account, scope, profile, provenance, state, expiresAt, evidenceTask]);
  return result.rows[0].id;
}

async function readProduct() {
  return (await client.query(`SELECT id, node_version_id, profile_id, state, surface, provider, account_id, repo_scope,
    expires_at, evidence_task_id FROM execution_grants WHERE profile_id = ANY($1) ORDER BY profile_id, node_version_id`,
  [expectedProfiles])).rows;
}

async function applyCandidate() {
  if (existsSync(migration)) await client.query(readFileSync(migration, 'utf8'));
}

it('给现役同机同账号登记普通开发与独立验收的两个单仓授权，且重复执行不改写身份', async () => {
  const mac = await createNode();
  const other = await createNode({ machineId: randomUUID(), canonical: 'xian-mac-m4' });
  const expiresAt = new Date(Date.now() + 86_400_000);
  const source = await createGrant(mac.current, { expiresAt });
  await createGrant(mac.old);
  await createGrant(other.current);
  await applyCandidate();
  const issued = await readProduct();
  expect(issued).toHaveLength(2);
  expect(issued).toEqual(expectedProfiles.map(profile => ({
    id: expect.any(String), node_version_id: mac.current, profile_id: profile, surface: 'harness',
    provider: 'codex', account_id: 'team6', repo_scope: [productRepo], state: 'active',
    expires_at: expiresAt, evidence_task_id: null,
  })));
  expect((await client.query('SELECT state, expires_at FROM execution_grants WHERE id = $1', [source])).rows[0])
    .toEqual({ state: 'active', expires_at: expiresAt });
  await applyCandidate();
  expect(await readProduct()).toEqual(issued);
});

it.each([
  ['错误机器登记', { machineId: randomUUID() }, {}],
  ['错误机器别名', { canonical: 'xian-mac-m4' }, {}],
  ['Linux 节点', { platform: 'linux' }, {}],
  ['已撤销当前版本', { versionState: 'revoked' }, {}],
  ['停用的机器登记', { registryState: 'inactive' }, {}],
  ['非机器登记', { type: 'account' }, {}],
  ['非 harness 入口', {}, { surface: 'legacy_executor' }],
  ['不同 provider', {}, { provider: 'claude' }],
  ['不同账号', {}, { account: 'team5' }],
  ['不同 profile', {}, { profile: 'managed-coding-workspace' }],
  ['包含其他仓库的来源范围', {}, { scope: [legacyRepo, productRepo] }],
  ['已撤销来源授权', {}, { state: 'revoked' }],
  ['已过期来源授权', {}, { expiresAt: new Date(0) }],
  ['单任务来源授权', {}, { evidenceTask: randomUUID() }],
])('%s 不会生成 Toonflow 授权', async (_name, machine, grant) => {
  const { current } = await createNode(machine);
  await createGrant(current, grant);
  await applyCandidate();
  expect(await readProduct()).toEqual([]);
});

it('回退只撤销本次发行及其同机继承授权，保留预存同键授权，不复活已撤销授权', async () => {
  const mac = await createNode();
  await createGrant(mac.current);
  const preexisting = await createGrant(mac.current, { scope: [productRepo], profile: expectedProfiles[1] });
  await applyCandidate();
  const issued = await readProduct();
  expect(issued).toHaveLength(2);
  const development = issued.find(row => row.profile_id === expectedProfiles[0]);
  const clone = await createGrant(mac.old, {
    scope: [productRepo], profile: expectedProfiles[0], provenance: 'baseline_clone/v1:' + development.id,
  });
  await client.query(readFileSync(rollback, 'utf8'));
  expect((await readProduct()).map(({ id, state }) => ({ id, state }))).toEqual(expect.arrayContaining([
    { id: development.id, state: 'revoked' }, { id: clone, state: 'revoked' }, { id: preexisting, state: 'active' },
  ]));
  await applyCandidate();
  const afterReapply = await readProduct();
  expect(afterReapply).toHaveLength(3);
  expect(afterReapply.find(({ id }) => id === development.id).state).toBe('revoked');
});
