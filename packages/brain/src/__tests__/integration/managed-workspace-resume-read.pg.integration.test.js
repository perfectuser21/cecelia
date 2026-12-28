import pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { readManagedWorkspaceResume } from '../../lib/managed-workspace-resume-read.js';

const schema = 'workspace_resume_read_' + randomUUID().replaceAll('-', '');
let admin, pool;
beforeAll(async () => {
  const database = process.env.DB_NAME || 'cecelia_scratch';
  if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) throw Error('requires scratch');
  const config = { database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
    password: process.env.DB_PASSWORD || '', port: Number(process.env.DB_PORT || 5432) };
  admin = new pg.Client(config); await admin.connect(); await admin.query(`CREATE SCHEMA "${schema}"`);
  pool = new pg.Pool({ ...config, options: `-c search_path=${schema}` });
  await pool.query(`CREATE TABLE tasks(id uuid primary key,status text,task_type text,executor_kind text,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb);
    CREATE TABLE task_events(task_id uuid,event_type text,payload jsonb);
    CREATE TABLE task_runs(task_id uuid,run_id text,status text,ended_at timestamptz,context jsonb,result jsonb);
    CREATE TABLE work_routing_receipts(id uuid,task_id uuid,evidence jsonb,supersedes_receipt_id uuid);
    CREATE TABLE task_leases(task_id uuid,claimer text,claimed_at timestamptz,released_at timestamptz,source text,lease_until timestamptz);
    CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text);`);
});
afterAll(async () => { if (pool) await pool.end(); if (admin) { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); } });
const trusted = { checkAuthority:async()=>true };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function fixture() {
  const task = randomUUID(), old = randomUUID(), run = randomUUID(), route = randomUUID();
  const scope = { status: 'frozen', exact_paths: ['src/example.js'] };
  const selection = { actor: 'worker', acceptance: ['verify'] };
  const payload = { current_run_id: run, base_repo: 'perfectuser21/cecelia', branch: 'cp-test', base_sha: 'a'.repeat(40), routing_receipt_id: route, director_coding_scope: scope };
  const inserted = await pool.query(`INSERT INTO tasks VALUES($1,'in_progress','codex_dev','external-worker','worker',now(),$2,$3) RETURNING claimed_at::text AS epoch`, [task, payload, { coding_pathway_selection: selection }]);
  const manifest = { schema_version:'managed-workspace-resume/v1',task_id:task,old_run_id:old,old_machine_id:'us-mac-m4',old_account_id:'team1',new_run_id:run,claimed_by:'worker',claim_epoch:inserted.rows[0].epoch,repo:payload.base_repo,branch:payload.branch,base_sha:payload.base_sha,scope,files:[{path:'src/example.js',sha256:'b'.repeat(64),mode:'100644'}],review_evidence:{schema_version:'managed-workspace-review-evidence/v1',base_sha:payload.base_sha,history_run_count:1,latest_exit_code:1,workspace_clean:false,evidence_sha256:'c'.repeat(64)} };
  await pool.query('INSERT INTO work_routing_receipts(id,task_id,evidence) VALUES($1,$2,$3)', [route,task,{director_coding_scope:scope,branch:payload.branch,base_sha:payload.base_sha}]);
  await pool.query("INSERT INTO task_runs VALUES($1,$2,'running',NULL,$4,'{}'),($1,$3,'failed',now(),$5,$6)", [task,run,old,{workspace_resume_reserved:true},{coding_launch:{machine_id:'us-mac-m4',account_id:'team1'}},{managed_coding_exit:{exit_code:1}}]);
  await pool.query("INSERT INTO task_events VALUES($1,'managed_workspace_resume_reserved',$2)", [task,{manifest,route_id:route,selection_sha256:hash(selection),evidence_sha256:'c'.repeat(64)}]);
  return { task, run, manifest };
}
it('普通运行不含恢复凭据时返回空结果', async () => {
  const f=await fixture(); await pool.query('DELETE FROM task_events WHERE task_id=$1',[f.task]);
  await pool.query("UPDATE task_runs SET context='{}' WHERE task_id=$1",[f.task]);
  expect(await readManagedWorkspaceResume(pool,f.task,f.run,trusted)).toBeNull();
});
it('只返回受保护事件绑定的新运行清单', async () => {
  const f=await fixture(); expect(await readManagedWorkspaceResume(pool,f.task,f.run,trusted)).toEqual(f.manifest);
});
it.each(['owner','scope','selection','run','old_run','old_account','stop','route','duplicate','history_count','exit_code','extra_evidence'])('身份或证据变化时拒绝 %s', async kind => {
  const f=await fixture();
  if(kind==='history_count')await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,review_evidence,history_run_count}','9') WHERE task_id=$1",[f.task]);
  if(kind==='exit_code')await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,review_evidence,latest_exit_code}','9') WHERE task_id=$1",[f.task]);
  if(kind==='extra_evidence')await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,review_evidence,path}',to_jsonb('/private'::text)) WHERE task_id=$1",[f.task]);
  if(kind==='owner')await pool.query("UPDATE tasks SET claimed_by='other' WHERE id=$1",[f.task]);
  if(kind==='scope')await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope,exact_paths}','[\"other\"]') WHERE id=$1",[f.task]);
  if(kind==='selection')await pool.query("UPDATE tasks SET result='{}' WHERE id=$1",[f.task]);
  if(kind==='old_account')await pool.query("UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,account_id}',to_jsonb('team2'::text)) WHERE task_id=$1 AND run_id<>$2",[f.task,f.run]);
  if(kind==='old_run')await pool.query("DELETE FROM task_runs WHERE task_id=$1 AND run_id<>$2",[f.task,f.run]);
  if(kind==='stop')await pool.query("INSERT INTO projection_commands VALUES($1,'tasks','cancel_requested')",[f.task]);
  if(kind==='run')await pool.query("UPDATE task_runs SET status='failed',ended_at=now() WHERE task_id=$1",[f.task]);
  if(kind==='route')await pool.query('INSERT INTO work_routing_receipts(id,task_id,supersedes_receipt_id) SELECT gen_random_uuid(),task_id,id FROM work_routing_receipts WHERE task_id=$1',[f.task]);
  if(kind==='duplicate')await pool.query("INSERT INTO task_events SELECT * FROM task_events WHERE task_id=$1",[f.task]);
  await expect(readManagedWorkspaceResume(pool,f.task,f.run,trusted)).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});

it('范围撤销后拒绝读取', async () => {
  const f=await fixture();
  await expect(readManagedWorkspaceResume(pool,f.task,f.run,{checkAuthority:async()=>false})).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});
it('F1 前缀使用既有的目录边界', async () => {
  const f=await fixture(), scope={status:'frozen',exact_paths:[],path_prefixes:['src/']};
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2::jsonb) WHERE id=$1",[f.task,scope]);
  await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2::jsonb) WHERE task_id=$1",[f.task,scope]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,scope}',$2::jsonb) WHERE task_id=$1",[f.task,scope]);
  expect((await readManagedWorkspaceResume(pool,f.task,f.run,trusted)).files[0].path).toBe('src/example.js');
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,files,0,path}',to_jsonb('src-other/file.js'::text)) WHERE task_id=$1",[f.task]);
  await expect(readManagedWorkspaceResume(pool,f.task,f.run,trusted)).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});

it('恢复预留缺少事件时拒绝而非返回普通运行', async () => {
  const f=await fixture(); await pool.query('DELETE FROM task_events WHERE task_id=$1',[f.task]);
  await expect(readManagedWorkspaceResume(pool,f.task,f.run,trusted)).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});

it('错误新运行不能被当成普通任务', async () => {
  const f=await fixture();
  await expect(readManagedWorkspaceResume(pool,f.task,randomUUID(),trusted)).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});

it('原认领时间的微秒差异不可通过', async () => {
  const f=await fixture();
  await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",[f.task]);
  await expect(readManagedWorkspaceResume(pool,f.task,f.run,trusted)).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});
it('真实任务读取路由返回绑定清单，普通任务为 204',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const app=express(),router=express.Router();registerTaskReadRoutes(router,pool,{managedWorkspaceResumeOptions:trusted});app.use('/api/brain/tasks',router);
 const f=await fixture();
 const result=await request(app).get(`/api/brain/tasks/${f.task}/managed-workspace-resume`).query({run_id:f.run});
 expect(result.status).toBe(200);expect(result.body).toEqual(f.manifest);
 await pool.query('DELETE FROM task_events WHERE task_id=$1',[f.task]);
 await pool.query("UPDATE task_runs SET context='{}' WHERE task_id=$1",[f.task]);
 expect((await request(app).get(`/api/brain/tasks/${f.task}/managed-workspace-resume`).query({run_id:f.run})).status).toBe(204);
});
