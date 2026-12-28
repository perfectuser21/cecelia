import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { vi } from 'vitest';
import { seedNoChange } from '../helpers/no-change-seed.js';

export function createResumePgFixture({prefix='workspace_pr_activate_',allowLoopback=false}={}) {
const schema=prefix+randomUUID().replaceAll('-','');
let admin,pool;
async function setup(){
 const localFetch=globalThis.fetch;
 vi.stubGlobal('fetch',async(url,options)=>{if(!allowLoopback)throw Error('test network prohibited');
  const host=new URL(typeof url==='string'?url:url.url??url.href).hostname;
  if(!['localhost','127.0.0.1','::1','[::1]'].includes(host))throw Error('test network prohibited');return localFetch(url,options);});
 const database=process.env.DB_NAME||'cecelia_scratch';
 if(database!=='cecelia_scratch'&&!(process.env.CI==='true'&&database==='cecelia_test'))throw Error('requires scratch');
 const cfg={database,host:process.env.DB_HOST||'/tmp',user:process.env.DB_USER||process.env.USER,password:process.env.DB_PASSWORD||'',port:Number(process.env.DB_PORT||5432)};
 admin=new pg.Client(cfg);await admin.connect();await admin.query(`CREATE SCHEMA "${schema}"`);
 pool=new pg.Pool({...cfg,options:`-c search_path=${schema}`});
 await pool.query(`CREATE TABLE tasks(id uuid PRIMARY KEY,title text,description text,area_id uuid,project_id uuid,
  task_type text,status text,executor_kind text,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb,
  pr_url text,pr_status text,pr_merged_at timestamptz,blocked_reason text,blocked_at timestamptz,blocked_until timestamptz,
  blocked_detail jsonb,error_message text,updated_at timestamptz,completed_at timestamptz,started_at timestamptz,review_status text);
  CREATE TABLE task_runs(id uuid DEFAULT gen_random_uuid(),task_id uuid,run_id text,status text,started_at timestamptz DEFAULT now(),ended_at timestamptz,error_message text,context jsonb,result jsonb,updated_at timestamptz DEFAULT now(),notion_synced_at timestamptz,notion_id text,notion_digest text);
  CREATE TABLE work_routing_receipts(id uuid,task_id uuid,source text,source_id text,canonical_task_type text,work_kind text,orchestrator text,repo text,evidence jsonb,supersedes_receipt_id uuid);
  CREATE TABLE task_events(id uuid DEFAULT gen_random_uuid(),task_id uuid,event_type text,payload jsonb,created_at timestamptz DEFAULT now());
  CREATE TABLE task_leases(task_id uuid,claimer text,claimed_at timestamptz,released_at timestamptz,source text,lease_until timestamptz);
  CREATE TABLE harness_gaps(source_task_id uuid,status text);
  CREATE TABLE task_dependencies(from_task_id uuid,to_task_id uuid,edge_type text);
  CREATE TABLE harness_gap_dependencies(source_task_id uuid,status text);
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
}
async function teardown(){vi.unstubAllGlobals();if(pool)await pool.end();if(admin){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();}}

async function fixture(){
 const data=await seedNoChange(pool), {input,identity}=data;
 const scope={status:'frozen',exact_paths:['src/example.js'],path_prefixes:[]};
 await pool.query(`UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2) WHERE id=$1`,[input.task_id,scope]);
 await pool.query(`UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2) WHERE task_id=$1`,[input.task_id,scope]);
 const old=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[input.task_id])).rows[0].payload;
 input.report=JSON.stringify({schema_version:'managed-workspace-resume-review/v1',task_id:input.task_id,old_run_id:input.run_id,
   claimer:input.claimer,claim_epoch:input.claim_epoch,approved_by:input.authority_claimer,verdict:'PASS',
   workspace_inspection:{actor:input.authority_claimer,verified:true,tracked_regular_changes_only:true,complete:true,clean:false,profile_verified:true,evidence_sha256:'f'.repeat(64)},
   repo:identity.repo,branch:identity.branch,base_sha:old.base_sha,scope,
   files:[{path:'src/example.js',sha256:'b'.repeat(64),mode:'100644'}],
   release:{commit:'c'.repeat(40),runner_sha256:'d'.repeat(64),coding_skill_sha256:'e'.repeat(64),managed_usage_sha256:'a'.repeat(64)}});
 let calls=0;
 const options={checkAuthority:async()=>true,readRelease:async()=>JSON.parse(input.report).release,
  readRemote:async x=>({...x,branch_present:false}),readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
  budget:async()=>({managedCoding:{available:true,max:1,running:0},user:{mode:'individual'}}),
  projectGate:async()=>true,reserveSeat:async()=>true,
  inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null}),
  launch:async ({task,runId,beforeStart})=>{calls++;await beforeStart();return {schema_version:'fleet-coding-start/v1',status:'accepted',task_id:task.id,run_id:runId,repo:identity.repo,branch:identity.branch,machine_id:identity.machine_id,account_id:identity.account_id};}};
 return {...data,options,calls:()=>calls};
}
async function prFixture() {
 const f=await fixture(),scope={status:'frozen',resolver:'director-cecelia-f1-v1',map_node:'F1',exact_paths:['src/example.js'],path_prefixes:[]};
 await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2::jsonb) WHERE id=$1",[f.input.task_id,scope]);
 await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2::jsonb) WHERE task_id=$1",[f.input.task_id,scope]);
 const report=JSON.parse(f.input.report);report.scope=scope;report.pr={number:7563,head:randomUUID().replaceAll('-','')+'1'.repeat(8)};report.files=[];report.workspace_inspection.clean=true;report.workspace_inspection.head=report.pr.head;f.input.report=JSON.stringify(report);
 const snapshot={repo:f.identity.repo,branch:f.identity.branch,base:report.base_sha,number:7563,url:'https://github.com/perfectuser21/cecelia/pull/7563',head:report.pr.head,main:'2'.repeat(40),merge_base:'3'.repeat(40),files:[{path:'src/example.js',status:'modified'}]};
 f.options.readPrRemote=async()=>structuredClone(snapshot);f.options.readRemote=async()=>{throw Error('zero-pr-reader-must-not-run');};
 return {...f,snapshot};
}
return {setup,teardown,fixture,prFixture,getPool:()=>pool};
}
