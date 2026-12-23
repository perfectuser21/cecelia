import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {DB_DEFAULTS} from '../../db-config.js';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { applyRegisteredGrants, productPlanDigest } from '../../../scripts/registered-coding/grants.mjs';

const mac = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1';
const slug = 'perfectuser21/zenithjoy-skills';
const url = process.env.TEST_DATABASE_URL;
const admin = new pg.Pool(url ? {connectionString:url} : DB_DEFAULTS);
let db, schema, plan, receipt;
const grantProfiles=['managed-coding-registered'];
async function enroll(apply=true, spec=plan, host=receipt) {
  return applyRegisteredGrants(db, spec, host, {apply});
}
beforeEach(async () => {
  const database = (await admin.query('SELECT current_database() AS name')).rows[0].name;
  if (!/_(test|scratch)$/.test(database)) throw Error('要求隔离测试库');
  schema='registered_product_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE SCHEMA '+schema);
  db=new pg.Pool({...(url?{connectionString:url}:DB_DEFAULTS),options:'-c search_path='+schema+',public'});
  await db.query("CREATE TABLE schema_version(version text primary key,description text,applied_at timestamptz); CREATE TABLE system_registry(id UUID PRIMARY KEY,type text,status text); CREATE TABLE tasks(id UUID PRIMARY KEY,status text,claimed_by text,result jsonb); CREATE TABLE map_scope_repositories(repo text,adapter_config jsonb)");
  for (const file of ['501_capacity_reservations.sql','503_execution_directory.sql']) {
    await db.query(readFileSync(new URL('../../../migrations/'+file,import.meta.url),'utf8'));
  }
  plan={repo:slug,task_id:randomUUID(),actor:'fixture-owner',node_version_id:randomUUID(),release_commit:'a'.repeat(40),
    base_branch:'feature/active',checkout:'/products/skills',qa_checkout:'/qa/skills',qa_image:'sha256:'+'b'.repeat(64),github_credential:'worker'};
  receipt={schema_version:'pstack-worker-enrollment/v1',status:'applied',plan_sha256:productPlanDigest(plan),operator:'root'};
  await db.query("INSERT INTO tasks VALUES($1,'in_progress',$2,'{}')",[plan.task_id,plan.actor]);
  await db.query("INSERT INTO map_scope_repositories VALUES('zenithjoy-skills',$1)",[{source_repo:slug}]);
  await db.query("INSERT INTO system_registry VALUES($1,'machine','active')",[mac]);
  await db.query("INSERT INTO execution_nodes(machine_registry_id,canonical_id) VALUES($1,'us-mac-m4')",[mac]);
  await db.query("INSERT INTO execution_node_versions(id,machine_registry_id,revision,identity_mode,worker_id,platform,endpoints,profile,config_hash,state) VALUES($1,$2,1,'legacy-v1','us-mac-m4','darwin','{}','{}','fixture','active')",[plan.node_version_id,mac]);
  await db.query("UPDATE execution_nodes SET current_version_id=$1",[plan.node_version_id]);
  await db.query("INSERT INTO execution_grants(node_version_id,surface,provider,account_id,repo_scope,profile_id,provenance,state,expires_at) VALUES($1,'harness','codex','team6',ARRAY['perfectuser21/cecelia'],'managed-coding','established','active',now()+interval '1 day')",[plan.node_version_id]);
});
afterAll(()=>admin.end());
afterEach(async () => {
  await db?.end();
  if(schema) await admin.query('DROP SCHEMA '+schema+' CASCADE');
});
it('只读计划、并发重复登记、原单签收和来源到期上限', async () => {
  expect((await enroll(false)).status).toBe('planned');
  expect((await db.query('SELECT id FROM execution_grants WHERE profile_id=ANY($1)',[grantProfiles])).rowCount).toBe(0);
  const [one,two]=await Promise.all([enroll(),enroll()]);
  expect(one.grant_ids).toEqual(two.grant_ids);
  const {rows}=await db.query('SELECT * FROM execution_grants WHERE profile_id=ANY($1) ORDER BY profile_id',[grantProfiles]);
  expect(rows.map(row=>row.profile_id)).toEqual(grantProfiles);
  expect((await db.query("SELECT id FROM execution_grants WHERE profile_id='managed-coding-registered-qa'")).rowCount).toBe(0);
  const source=(await db.query("SELECT expires_at FROM execution_grants WHERE profile_id='managed-coding'")).rows[0];
  for (const row of rows) {
    expect(row.repo_scope).toEqual([slug]); expect(row.expires_at).toEqual(source.expires_at);
    expect(row.account_id).toBe('team6'); expect(row.state).toBe('active');
  }
  const {result}= (await db.query('SELECT result FROM tasks WHERE id=$1',[plan.task_id])).rows[0];
  expect(result.registered_coding_operations).toHaveLength(1);
  expect(result.registered_coding_operations[0]).toMatchObject({repo:slug,actor:plan.actor,node_version_id:plan.node_version_id,grant_ids:one.grant_ids});
  await db.query("UPDATE execution_grants SET state='revoked' WHERE profile_id=$1",[grantProfiles[0]]);
  await expect(enroll()).rejects.toThrow('grant_unavailable');
});
it.each(['unknown-map','duplicate-map','revoked','expired','broad','old-node','wrong-owner','dry-host'])('拒绝 %s 且不增加授权', async problem => {
  if(problem==='unknown-map') await db.query('DELETE FROM map_scope_repositories');
  if(problem==='duplicate-map') await db.query('INSERT INTO map_scope_repositories SELECT * FROM map_scope_repositories');
  if(problem==='revoked') await db.query("UPDATE execution_grants SET state='revoked'");
  if(problem==='expired') await db.query("UPDATE execution_grants SET expires_at=now()-interval '1 second'");
  if(problem==='broad') await db.query("INSERT INTO execution_grants(node_version_id,surface,provider,account_id,repo_scope,profile_id,provenance,state) SELECT node_version_id,surface,provider,account_id,ARRAY['*'],'managed-coding-registered',provenance,state FROM execution_grants");
  if(problem==='old-node') plan.node_version_id=randomUUID();
  if(problem==='wrong-owner') plan.actor='someone-else';
  receipt.plan_sha256=productPlanDigest(plan);
  if(problem==='dry-host') receipt.status='planned';
  const before=(await db.query('SELECT id FROM execution_grants')).rowCount;
  await expect(enroll()).rejects.toThrow();
  expect((await db.query('SELECT id FROM execution_grants')).rowCount).toBe(before);
  expect((await db.query('SELECT result FROM tasks')).rows[0].result).toEqual({});
});
