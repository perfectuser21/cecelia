import { randomUUID } from 'node:crypto';
import { seedNoChange } from '../helpers/no-change-seed.js';
import pg from 'pg';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { activateManagedResume } from '../../lib/managed-resume.js';
import { claimDispatchCandidate } from '../../lib/project-dispatch.js';

const schema='resume_'+randomUUID().replaceAll('-','');
let admin,pool;
beforeAll(async()=>{
 const database=process.env.DB_NAME||'cecelia_scratch';
 if(database!=='cecelia_scratch'&&!(process.env.CI==='true'&&database==='cecelia_test'))throw Error('requires scratch');
 const cfg={database,host:process.env.DB_HOST||'/tmp',user:process.env.DB_USER||process.env.USER,password:process.env.DB_PASSWORD||'',port:Number(process.env.DB_PORT||5432)};
 admin=new pg.Client(cfg);await admin.connect();await admin.query(`CREATE SCHEMA "${schema}"`);
 pool=new pg.Pool({...cfg,options:`-c search_path=${schema}`});
 await pool.query(`CREATE TABLE tasks(id uuid PRIMARY KEY,title text,description text,area_id uuid,project_id uuid,
  task_type text,status text,executor_kind text,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb,
  pr_url text,pr_status text,pr_merged_at timestamptz,blocked_reason text,blocked_at timestamptz,blocked_until timestamptz,
  blocked_detail jsonb,error_message text,updated_at timestamptz,completed_at timestamptz,started_at timestamptz);
  CREATE TABLE task_runs(id uuid DEFAULT gen_random_uuid(),task_id uuid,run_id text,status text,started_at timestamptz,ended_at timestamptz,error_message text,context jsonb,result jsonb);
  CREATE TABLE work_routing_receipts(id uuid,task_id uuid,source text,source_id text,canonical_task_type text,work_kind text,orchestrator text,repo text,evidence jsonb,supersedes_receipt_id uuid);
  CREATE TABLE task_events(id uuid DEFAULT gen_random_uuid(),task_id uuid,event_type text,payload jsonb);
  CREATE TABLE task_leases(task_id uuid,claimer text,claimed_at timestamptz,released_at timestamptz,source text,lease_until timestamptz);
  CREATE TABLE callback_queue(task_id uuid,run_id text,processed_at timestamptz);
  CREATE TABLE device_locks(device_name text,locked_by text);
  CREATE TABLE capacity_reservations(task_id uuid,status text);
  CREATE TABLE headed_task_takeovers(task_id uuid);
  CREATE TABLE kernel_controller_sessions(task_id uuid,status text);
  CREATE TABLE initiative_runs(current_task_id uuid,phase text);
  CREATE TABLE projection_commands(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),target text,external_id text,entity_type text,entity_id uuid,
    command_type text,payload jsonb DEFAULT '{}',status text DEFAULT 'pending',attempts integer DEFAULT 0,
    available_at timestamptz DEFAULT NOW(),reason text,created_at timestamptz DEFAULT NOW(),leased_at timestamptz,processed_at timestamptz,
    UNIQUE(target,external_id,command_type));
  CREATE TABLE cecelia_events(event_type text,source text,payload jsonb);`);
});
afterAll(async()=>{if(pool)await pool.end();if(admin){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();}});
async function fixture(){
 const data=await seedNoChange(pool),{input,identity}=data;
 await pool.query("UPDATE tasks SET result=NULL WHERE id=$1",[input.task_id]);
 const evidence=(name)=>({actor:input.authority_claimer,evidence:name,evidence_sha256:'c'.repeat(64)});
 const w={...evidence('workspace'),repo:identity.repo,branch:identity.branch,head:'a'.repeat(40),clean:true,path:'/isolated/worktree'};
 const l={...evidence('lineage'),task_id:input.task_id,run_id:input.run_id,claimer:input.claimer,claim_epoch:input.claim_epoch,verified:true};
 input.report=JSON.stringify({schema_version:'managed-resume-review/v1',task_id:input.task_id,run_id:input.run_id,claimer:input.claimer,
 claim_epoch:input.claim_epoch,approved_by:input.authority_claimer,verdict:'PASS',workspace_inspection:w,lineage_inspection:l,
 evidence_review:{actor:input.authority_claimer,result:'PASS',method:'sha256',entries:[w,l].map(x=>({ref:x.evidence,sha256:x.evidence_sha256,verified:true}))}});
 const options={readRemote:async x=>({...x,branch_present:false}),readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
 inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})};
 return {...data,options};
}
it('激活保留原运行，真实调度认领只能成功一次',async()=>{
 const {input,options}=await fixture();
 expect(await activateManagedResume({pool,input},options)).toEqual({status:'activated'});
 expect(await activateManagedResume({pool,input},options)).toEqual({status:'activated',replay:true});
 const row=(await pool.query('SELECT * FROM tasks WHERE id=$1',[input.task_id])).rows[0];
 expect(row.status).toBe('queued');expect(row.payload.current_run_id).toBeUndefined();expect(row.claimed_by).toBeNull();
 expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[input.task_id])).rows[0].n).toBe(1);
 const [a,b]=await Promise.all([claimDispatchCandidate(pool,row,'scheduler-a'),claimDispatchCandidate(pool,row,'scheduler-b')]);
 expect(a.rowCount+b.rowCount).toBe(1);
});
it.each(['selection','artifact','candidate','lease','expired','released','stop','callback','workspace','lineage','worker','remote','authority','other_run','runtime'])('拒绝不安全状态 %s',async kind=>{
 const {input,options}=await fixture();
 if(kind==='selection')await pool.query("UPDATE tasks SET result='{\"coding_pathway_selection\":{}}' WHERE id=$1",[input.task_id]);
 if(kind==='candidate')await pool.query("UPDATE tasks SET result='{\"ship_candidate\":{}}' WHERE id=$1",[input.task_id]);
 if(kind==='artifact')await pool.query("UPDATE task_runs SET result=result||'{\"artifacts\":[\"x\"]}' WHERE task_id=$1",[input.task_id]);
 if(['lease','expired','released'].includes(kind)) await pool.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until,released_at)
 VALUES($1,$2,$3,'claim',${kind==='expired'?"now()-interval '1 hour'":"now()+interval '1 hour'"},${kind==='released'?'now()':'NULL'})`,[input.task_id,input.claimer,input.claim_epoch]);
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[input.task_id]);
 if(kind==='callback')await pool.query('INSERT INTO callback_queue(task_id,run_id) VALUES($1,$2)',[input.task_id,input.run_id]);
 if(kind==='workspace'||kind==='lineage'){const r=JSON.parse(input.report);if(kind==='workspace')r.workspace_inspection.clean=false;else r.lineage_inspection.verified=false;input.report=JSON.stringify(r);}
 if(kind==='worker')options.inspect=async()=>({status:'running'});
 if(kind==='remote')options.readRemote=async()=>{throw Error('remote unavailable');};
 if(kind==='authority')input.authority_claimer='other';
 if(kind==='other_run')await pool.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,$2,'running')",[input.task_id,randomUUID()]);
 if(kind==='runtime')options.readOwners=async()=>({ok:true,ids:new Set([input.task_id]),runs:new Set()});
 await expect(activateManagedResume({pool,input},options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
});
it('并发激活只写入一个事件',async()=>{
 const {input,options}=await fixture();
 const result=await Promise.allSettled([activateManagedResume({pool,input},options),activateManagedResume({pool,input},options)]);
 expect(result.some(x=>x.status==='fulfilled')).toBe(true);
 expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[input.task_id])).rows[0].n).toBe(1);
});
it('真实内服路由要求凭据并激活原单',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const {input,options}=await fixture(),old=process.env.CECELIA_INTERNAL_TOKEN;
 process.env.CECELIA_INTERNAL_TOKEN='test-resume-token';
 try {
  const app=express();app.use(express.json());app.use(createCodingMergeGateRouter({pool,managedResumeOptions:options}));
  expect((await request(app).post('/managed-exit/activate-resume').send(input)).status).toBe(401);
  expect((await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','wrong').send(input)).status).toBe(401);
  const reply=await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','test-resume-token').send(input);
  expect(reply.status).toBe(200);expect(reply.body.status).toBe('activated');
  const replay=await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','test-resume-token').send(input);
  expect(replay.status).toBe(200);expect(replay.body.replay).toBe(true);
 }finally{if(old===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=old;}
});
