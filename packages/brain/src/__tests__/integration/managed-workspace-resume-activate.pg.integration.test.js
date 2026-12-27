import { randomUUID } from 'node:crypto';
import { seedNoChange } from '../helpers/no-change-seed.js';
import pg from 'pg';
import { beforeAll,afterAll,it,expect,vi } from 'vitest';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';


const schema='workspace_activate_'+randomUUID().replaceAll('-','');
let admin,pool;
beforeAll(async()=>{
 const localFetch=globalThis.fetch;
 vi.stubGlobal('fetch',async(url,options)=>{const host=new URL(typeof url==='string'?url:url.url??url.href).hostname;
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
  CREATE TABLE task_runs(id uuid DEFAULT gen_random_uuid(),task_id uuid,run_id text,status text,started_at timestamptz DEFAULT now(),ended_at timestamptz,error_message text,context jsonb,result jsonb,updated_at timestamptz DEFAULT now());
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
});
afterAll(async()=>{vi.unstubAllGlobals();if(pool)await pool.end();if(admin){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();}});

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
it('并发请求最多预约并启动一次，保留原认领与选择',async()=>{
 const f=await fixture(), original=(await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result;
 const results=await Promise.allSettled([activateManagedWorkspaceResume({pool,input:f.input},f.options),activateManagedWorkspaceResume({pool,input:f.input},f.options)]);
 expect(results.some(x=>x.status==='fulfilled')).toBe(true);expect(f.calls()).toBe(1);
 const t=(await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
 expect(t.status).toBe('in_progress');expect(t.claimed_by).toBe(f.input.claimer);expect(t.result).toEqual(original);
 const runs=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1',[f.input.task_id])).rows;
 expect(runs).toHaveLength(2);const current=runs.find(x=>x.run_id===t.payload.current_run_id);
 expect(current.context.coding_launch).toMatchObject({schema_version:'fleet-coding-start/v1',status:'accepted'});
 expect(current.context.workspace_resume_reserved).toBe(true);
});
it('回执不明保留预留且重放不重新发起',async()=>{
 const f=await fixture();let calls=0;f.options.launch=async ({beforeStart})=>{calls++;await beforeStart();throw Object.assign(Error('unknown'),{dispatchUncertain:true});};
 expect((await activateManagedWorkspaceResume({pool,input:f.input},f.options)).status).toBe('unknown');
 await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(calls).toBe(1);
 const t=(await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];expect(t.status).toBe('in_progress');
});

it.each(['stop','lease','scope','release','exit','owner','files','bytes'])('拒绝不安全的 %s',async kind=>{
 const f=await fixture();
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);
 if(kind==='lease')await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()+interval '1 hour')",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
 if(kind==='scope')f.options.checkAuthority=async()=>false;
 if(kind==='release')f.options.readRelease=async()=>({commit:'1'.repeat(40),runner_sha256:'d'.repeat(64),coding_skill_sha256:'e'.repeat(64),managed_usage_sha256:'a'.repeat(64)});
 if(kind==='exit')f.options.inspect=async()=>({status:'running'});
 if(kind==='owner')f.options.readOwners=async()=>({ok:true,ids:new Set([f.input.task_id]),runs:new Set()});
 if(kind==='files'){const r=JSON.parse(f.input.report);r.files[0].path='src-other/file';f.input.report=JSON.stringify(r);}
 if(kind==='bytes'){const r=JSON.parse(f.input.report);r.files[0].bytes='forbidden';f.input.report=JSON.stringify(r);}
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
});
it('inspect 回执不伪装为 accepted',async()=>{
 const f=await fixture();f.options.launch=async ({beforeStart,task,runId})=>{await beforeStart();return {schema_version:'fleet-coding-inspect/v1',status:'running',task_id:task.id,run_id:runId};};
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('unknown');
 const run=(await pool.query('SELECT context FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0];expect(run.context.coding_launch).toBeUndefined();
});
it('取消写入在启动确认期间受同一所有权锁保护',async()=>{
 const f=await fixture(),{recordProjectionCommand}=await import('../../projection/commands.js');let pending;
 const original=f.options.launch;
 f.options.launch=async args=>{
  pending=recordProjectionCommand(pool,{target:'test',externalId:f.input.task_id,entityId:f.input.task_id,commandType:'cancel_requested'});
  expect(await Promise.race([pending.then(()=> 'written'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),40))])).toBe('waiting');
  return original(args);
 };
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(result.status).toBe('accepted');expect((await pending).entity_id).toBe(f.input.task_id);
});
it('核验中收到停止请求时拒绝预留',async()=>{
 const f=await fixture();let sent=false;
 f.options.readRemote=async x=>{if(!sent){sent=true;await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);}return {...x,branch_present:false};};
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
 expect(f.calls()).toBe(0);
});
it('相同请求只读重放，变更报告不可复用',async()=>{
 const f=await fixture(), result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(await activateManagedWorkspaceResume({pool,input:f.input},f.options)).toMatchObject({replay:true,run_id:result.run_id});
 await expect(activateManagedWorkspaceResume({pool,input:{...f.input,report:f.input.report+' '}},f.options)).rejects.toBeTruthy();
 expect(f.calls()).toBe(1);
});
it('真实内服激活路由要求凭据并复用预留',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const f=await fixture(),old=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='workspace-token';
 try{
  const app=express();app.use(express.json());app.use(createCodingMergeGateRouter({pool,managedWorkspaceResumeOptions:f.options}));
  expect((await request(app).post('/managed-exit/activate-workspace-resume').send(f.input)).status).toBe(401);
  const ok=await request(app).post('/managed-exit/activate-workspace-resume').set('X-Internal-Token','workspace-token').send(f.input);
  expect(ok.status).toBe(200);expect(ok.body.status).toBe('accepted');
  const again=await request(app).post('/managed-exit/activate-workspace-resume').set('X-Internal-Token','workspace-token').send(f.input);
  expect(again.status).toBe(200);expect(again.body.replay).toBe(true);expect(f.calls()).toBe(1);
 }finally{if(old===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=old;}
});

it('范围权威在未提交的在运行状态下核验，拒绝时原子回滚',async()=>{
 const f=await fixture();let observed=false;
 f.options.checkAuthority=async (db,t)=>{
  const inside=(await db.query('SELECT status FROM tasks WHERE id=$1',[t.id])).rows[0].status;
  const outside=(await pool.query('SELECT status FROM tasks WHERE id=$1',[t.id])).rows[0].status;
  expect(inside).toBe('in_progress');expect(outside).toBe('blocked');observed=true;return false;
 };
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
 expect(observed).toBe(true);expect(f.calls()).toBe(0);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
});
it('真实 F1 权威与真实项目闸在预留事务中通过，权威撤销则回滚',async()=>{
 const {resolveF1Scope}=await import('../../workflow-foundation/director-f1.js');
 const {f1ScopedBranch}=await import('../../workflow-foundation/director-f1-domains.js');
 const {digest}=await import('../../orchestrator/commander-decision.js');
 const {digestMapManifest}=await import('../../lib/map-manifest-schema.js');
 const {digestMapProjection,MAP_PROJECTOR_VERSION}=await import('../../lib/map-projector.js');
 const f=await fixture(),area='bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358',project='b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
 await pool.query(`ALTER TABLE tasks ADD COLUMN prd_content text;
  ALTER TABLE initiative_runs ADD COLUMN orchestrator_version text;
  ALTER TABLE work_routing_receipts ADD COLUMN router_version text,ADD COLUMN pipeline text,ADD COLUMN change_kind text,
   ADD COLUMN impact_contract_required boolean,ADD COLUMN map_scope jsonb,ADD COLUMN anchor_generation int DEFAULT 0,
   ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN map_scope_validation_version text;
  CREATE TABLE execution_nodes(canonical_id text,machine_registry_id uuid,current_version_id uuid);
  CREATE TABLE execution_node_versions(id uuid,machine_registry_id uuid,state text,endpoints jsonb,platform text DEFAULT 'darwin');
  CREATE TABLE execution_grants(id uuid,node_version_id uuid,state text,surface text,provider text,account_id text,profile_id text,repo_scope text[],expires_at timestamptz,evidence_task_id uuid);
  CREATE TABLE system_registry(id uuid,name text,metadata jsonb,status text,type text DEFAULT 'machine');
  CREATE TABLE map_scope_repositories(scope_key text,repo text,adapter_key text,adapter_config jsonb);
  CREATE TABLE map_manifest_versions(id uuid,scope_key text,status text,manifest jsonb,digest text);
  CREATE TABLE map_projection_runs(id uuid,scope_key text,status text,projection_digest text,manifest_version_id uuid,manifest_digest text,projector_version text,fact_revisions jsonb);
  CREATE TABLE map_projection_nodes(run_id uuid,node_id text,node_type text,node_key text,name text,source_refs jsonb,attributes jsonb);
  CREATE TABLE map_projection_edges(run_id uuid,edge_id text,edge_type text,edge_key text,from_node_id text,to_node_id text,source_refs jsonb,attributes jsonb);
  CREATE TABLE projects(id uuid,area_id uuid,status text);CREATE TABLE areas(id uuid,archived boolean);
  `);
 const machine=randomUUID(),version=randomUUID(),manifest=randomUUID(),projection=randomUUID();
 const capability={key:'F1',exact_paths:['scripts/ci/run-basic-check.mjs'],path_prefixes:['scripts/ci/']};
 await pool.query("INSERT INTO system_registry(id,name,metadata,status) VALUES($1,'worker','{}','active')",[machine]);
 await pool.query("INSERT INTO execution_node_versions(id,machine_registry_id,state,endpoints) VALUES($1,$2,'active',$3)",[version,machine,{worker:'http://127.0.0.1:15231'}]);
 await pool.query("INSERT INTO execution_nodes VALUES('us-mac-m4',$1,$2)",[machine,version]);
 await pool.query("INSERT INTO execution_grants VALUES(gen_random_uuid(),$1,'active','harness','codex','team6','managed-coding',ARRAY['perfectuser21/cecelia'],NULL,NULL)",[version]);
 await pool.query("INSERT INTO map_scope_repositories VALUES('cecelia','cecelia','legacy-ledger-v1',$1)",[{aliases:['perfectuser21/cecelia']}]);
 const manifestBody={capabilities:[capability]},manifestDigest=digestMapManifest(manifestBody);
 const node={node_id:'a'.repeat(64),node_type:'capability',node_key:'F1',name:'F1',source_refs:[],attributes:{exact_paths:capability.exact_paths,path_prefixes:capability.path_prefixes}};
 const projectionDigest=digestMapProjection({scope_key:'cecelia',manifest_digest:manifestDigest,fact_revisions:{},projector_version:MAP_PROJECTOR_VERSION,nodes:[node],edges:[]});
 await pool.query("INSERT INTO map_manifest_versions VALUES($1,'cecelia','active',$2,$3)",[manifest,manifestBody,manifestDigest]);
 await pool.query("INSERT INTO map_projection_runs VALUES($1,'cecelia','active',$2,$3,$4,$5,'{}')",[projection,projectionDigest,manifest,manifestDigest,MAP_PROJECTOR_VERSION]);
 await pool.query("INSERT INTO map_projection_nodes VALUES($1,$2,'capability','F1','F1','[]',$3)",[projection,node.node_id,node.attributes]);
 await pool.query("INSERT INTO areas VALUES($1,false)",[area]);await pool.query("INSERT INTO projects VALUES($1,$2,'active')",[project,area]);
 const oldRoutes=process.env.DIRECTOR_PROJECT_ROUTES,oldWrite=process.env.DIRECTOR_INTAKE_WRITE;
 const grant={area_id:area,project_id:project,expires_at:'2099-01-01T00:00:00Z',workflows:[],coding:{map_node:'F1'}};
 process.env.DIRECTOR_PROJECT_ROUTES=JSON.stringify([grant]);process.env.DIRECTOR_INTAKE_WRITE='1';
 try {
  const prior=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].payload;
  const request={kind:'coding',area_id:area,project_id:project,request_id:prior.director_request_id,title:'修复 CI 脚本',goal:'修复 CI 脚本问题',depends_on:[]};
  const scope=await resolveF1Scope(pool,request,grant);expect(scope).toBeTruthy();
  const branch=f1ScopedBranch(request,scope),p={...prior,base_ref:'refs/heads/main',map_scope:['F1'],change_kind:'code',branch,director_coding_scope:scope,director_request_hash:digest(request)};
  const e={branch,base_sha:p.base_sha,base_repo:p.base_repo,base_ref:p.base_ref,director_coding_scope:scope,
   director_machine:{request_hash:p.director_request_hash,task_id:f.input.task_id,request_id:p.director_request_id,area_id:area,project_id:project}};
  await pool.query(`UPDATE tasks SET area_id=$2,project_id=$3,title=$4,description=$5,payload=$6 WHERE id=$1`,[f.input.task_id,area,project,request.title,request.goal,p]);
  await pool.query(`UPDATE work_routing_receipts SET source_id=$2,evidence=$3,router_version='work-router-v1',pipeline='agent_development',
   change_kind='code',impact_contract_required=false,map_scope='["F1"]',map_scope_validation_version='active-business-node-v1' WHERE task_id=$1`,
  [f.input.task_id,`director:${area}:${project}:${p.director_request_id}`,e]);
  await pool.query(`UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,branch}',to_jsonb($2::text)),
   result=jsonb_set(result,'{managed_coding_exit,branch}',to_jsonb($2::text)) WHERE task_id=$1`,[f.input.task_id,branch]);
  await pool.query(`UPDATE task_events SET payload=jsonb_set(payload,'{branch}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled'`,[f.input.task_id,branch]);
  const report=JSON.parse(f.input.report);Object.assign(report,{branch,scope,files:[{path:'scripts/ci/run-basic-check.mjs',sha256:'b'.repeat(64),mode:'100644'}]});f.input.report=JSON.stringify(report);
  f.identity.branch=branch;delete f.options.checkAuthority;delete f.options.projectGate;delete f.options.reserveSeat;
  const {hasBlockedWorkspaceF1Authority}=await import('../../lib/managed-project-dispatch.js');
  const blockedAuthority=async()=>{const {rows:[task]}=await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id]);return hasBlockedWorkspaceF1Authority(pool,task,{runId:f.input.run_id,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch});};
  expect(await blockedAuthority()).toBe(true);
  await pool.query("UPDATE tasks SET blocked_reason='other' WHERE id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE tasks SET blocked_reason='managed_coding_worker_exited',status='queued' WHERE id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[f.input.task_id]);
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
  await pool.query("INSERT INTO work_routing_receipts(id,task_id,supersedes_receipt_id) SELECT gen_random_uuid(),task_id,id FROM work_routing_receipts WHERE task_id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query('DELETE FROM work_routing_receipts WHERE task_id=$1 AND supersedes_receipt_id IS NOT NULL',[f.input.task_id]);
  const {canDispatchBlockedWorkspaceF1}=await import('../../lib/managed-project-dispatch.js');
  const blockedProject=async()=>{const {rows:[task]}=await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id]);return canDispatchBlockedWorkspaceF1(pool,task,{runId:f.input.run_id,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch});};
  expect(await blockedProject()).toBe(true);
  const blockedPeer=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[blockedPeer,project]);
  expect(await blockedProject()).toBe(false);await pool.query('DELETE FROM tasks WHERE id=$1',[blockedPeer]);
  const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
  const originalReport=f.input.report,prReport=JSON.parse(originalReport),head='1'.repeat(40),main='2'.repeat(40);
  Object.assign(prReport,{pr:{number:7654,head},expected_main:main,files:[]});prReport.workspace_inspection.clean=true;prReport.workspace_inspection.head=head;
  f.input.report=JSON.stringify(prReport);
  const github={repo:p.base_repo,branch,base:p.base_sha,number:7654,url:`https://github.com/${p.base_repo}/pull/7654`,head,main,merge_base:main,files:[{path:'scripts/ci/run-basic-check.mjs',status:'modified'}]};
  const updateOptions={...f.options,readPrRemote:async()=>github,submitUpdate:async()=>{throw Error('must not submit');}};
  expect((await updateManagedPrBranch({pool,input:f.input},updateOptions)).status).toBe('up_to_date');
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  await expect(updateManagedPrBranch({pool,input:f.input},updateOptions)).rejects.toBeTruthy();
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);f.input.report=originalReport;
  const occupant=randomUUID();await pool.query("INSERT INTO tasks(id,status,task_type,claimed_by) VALUES($1,'queued','codex_dev','capacity-holder')",[occupant]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  await pool.query('DELETE FROM tasks WHERE id=$1',[occupant]);
  f.options.budget=async()=>({managedCoding:{available:true,max:100,running:0},user:{mode:'individual'}});
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  expect(f.calls()).toBe(0);
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
  const peer=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[peer,project]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  await pool.query('DELETE FROM tasks WHERE id=$1',[peer]);
  const {createRequire}=await import('node:module');
  const {createFleetWorkerServer}=createRequire(import.meta.url)('../../../scripts/fleet-worker/fleet-worker.cjs');
  const token='fixture-managed-workspace-token-at-least-32-bytes', priorToken=process.env.KERNEL_FLEET_BRIDGE_TOKEN;
  let observed=false, finished=false, startCount=0;
  const server=createFleetWorkerServer({machineId:'us-mac-m4',attemptToken:token,codingRunner:{
   start:async identity=>{startCount++;const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
    const read=await readManagedWorkspaceResume(pool,identity.task_id,identity.run_id);observed=Boolean(read);return {status:'accepted'};},
   inspect:async identity=>finished?({status:'exited',exit_code:identity.run_id===f.input.run_id?1:2,signal:null}):({status:'running'})}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const http=await import('node:http');
  const proxy=http.createServer((incoming,outgoing)=>{
   const upstream=http.request({host:'127.0.0.1',port:server.address().port,path:incoming.url,method:incoming.method,headers:incoming.headers},response=>{
    if(incoming.url==='/coding/runs/start'){response.resume();outgoing.socket.destroy();return;}
    outgoing.writeHead(response.statusCode,response.headers);response.pipe(outgoing);
   });
   upstream.on('error',()=>outgoing.destroy());incoming.pipe(upstream);
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  try {
   process.env.KERNEL_FLEET_BRIDGE_TOKEN=token;
   await pool.query('UPDATE execution_node_versions SET endpoints=$2 WHERE id=$1',[version,{worker:`http://127.0.0.1:${proxy.address().port}`}]);
   delete f.options.launch;
   const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('confirmed');expect(observed).toBe(true);
   const saved=(await pool.query('SELECT context FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0];
   expect(saved.context.coding_launch).toMatchObject({schema_version:'fleet-coding-inspect/v1',status:'running',task_id:f.input.task_id,run_id:result.run_id});
   const replay=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(replay.replay).toBe(true);expect(startCount).toBe(1);
   finished=true;const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');
   await pool.query("UPDATE task_events SET event_type='hidden_reservation' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
   expect((await reconcileManagedCodingExit({pool,taskId:f.input.task_id},{emit:async()=>{}})).status).toBe('unconfirmed');
   await pool.query("UPDATE task_events SET event_type='managed_workspace_resume_reserved' WHERE task_id=$1 AND event_type='hidden_reservation'",[f.input.task_id]);
   expect((await reconcileManagedCodingExit({pool,taskId:f.input.task_id},{emit:async()=>{}})).status).toBe('failed');
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
   const exitEvidence=(await pool.query('SELECT result FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].result;
   // A late exit may arrive after a terminal task has released its original claim.
   await pool.query("UPDATE task_runs SET status='running',ended_at=NULL,error_message=NULL,result='{}' WHERE run_id=$1",[result.run_id]);
   await pool.query("UPDATE tasks SET status='completed',claimed_by=NULL,claimed_at=NULL WHERE id=$1",[f.input.task_id]);
   const {createPastRunReaper}=await import('../../lib/managed-coding-past-runs.js');
   await pool.query("UPDATE task_events SET event_type='hidden_reservation' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
   await createPastRunReaper({emit:async()=>{}})(pool);
   expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].status).toBe('running');
   await pool.query("UPDATE task_events SET event_type='managed_workspace_resume_reserved' WHERE task_id=$1 AND event_type='hidden_reservation'",[f.input.task_id]);
   await createPastRunReaper({emit:async()=>{}})(pool);
   expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].status).toBe('failed');
   await pool.query("UPDATE task_runs SET result=$2,error_message='managed_coding_worker_exited' WHERE run_id=$1",[result.run_id,exitEvidence]);
   await pool.query("UPDATE tasks SET status='blocked',claimed_by=$2,claimed_at=$3::timestamptz,blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
   await pool.query("INSERT INTO execution_grants VALUES(gen_random_uuid(),$1,'active','harness','codex','team1','managed-coding',ARRAY['perfectuser21/cecelia'],NULL,NULL)",[version]);
   const nextReport=JSON.parse(f.input.report);nextReport.old_run_id=result.run_id;
   const nextInput={...f.input,run_id:result.run_id,report:JSON.stringify(nextReport)};delete f.options.inspect;
   await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1 AND account_id='team6'",[version]);
   await expect(activateManagedWorkspaceResume({pool,input:nextInput},f.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT count(*)::int n FROM task_runs WHERE task_id=$1',[f.input.task_id])).rows[0].n).toBe(2);
   await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1 AND account_id='team6'",[version]);
   const next=await activateManagedWorkspaceResume({pool,input:nextInput},f.options);expect(next.status).toBe('confirmed');
   const after=(await pool.query('SELECT claimed_by,claimed_at::text AS epoch,result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
   expect(after.claimed_by).toBe(f.input.claimer);expect(after.epoch).toBe(f.input.claim_epoch);
   expect(after.result.coding_pathway_selection.actor).toBe(f.input.claimer);
   expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id])).rows[0].n).toBe(2);
   // e37: legacy serial scope has no frozen paths and no base_ref; only a clean workspace is admissible.
   await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[f.input.task_id]);
   const serial=await fixture(),serialScope={status:'serial',resolver:'director-exact-scope-v1',gap:'request_binding_missing',map_node:'F1'};
   const serialRow=(await pool.query('SELECT * FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0];
   const serialPayload={...serialRow.payload,director_coding_scope:serialScope,change_kind:null};
   serialPayload.director_request_hash=digest({kind:'coding',area_id:area,project_id:project,request_id:serialPayload.director_request_id,
     title:serialRow.title,goal:serialRow.description,depends_on:serialPayload.depends_on});
   const serialEvidence={branch:serialPayload.branch,base_sha:serialPayload.base_sha,director_coding_scope:serialScope,
    director_machine:{request_hash:serialPayload.director_request_hash,task_id:serial.input.task_id,request_id:serialPayload.director_request_id,area_id:area,project_id:project}};
   await pool.query('UPDATE tasks SET area_id=$2,project_id=$3,payload=$4 WHERE id=$1',[serial.input.task_id,area,project,serialPayload]);
   await pool.query(`UPDATE work_routing_receipts SET source_id=$2,evidence=$3,router_version='work-router-v1',pipeline='agent_development',
    impact_contract_required=false,map_scope_validation_version='active-business-node-v1' WHERE task_id=$1`,
    [serial.input.task_id,`director:${area}:${project}:${serialPayload.director_request_id}`,serialEvidence]);
   const sr=JSON.parse(serial.input.report);sr.scope=serialScope;sr.files=[];sr.workspace_inspection.clean=true;serial.input.report=JSON.stringify(sr);
   serial.options.budget=async()=>({managedCoding:{available:true,max:100,running:0},user:{mode:'individual'}});
   delete serial.options.checkAuthority;delete serial.options.projectGate;delete serial.options.reserveSeat;delete serial.options.launch;
   const conflict=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[conflict,project]);
   await expect(activateManagedWorkspaceResume({pool,input:serial.input},serial.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0].status).toBe('blocked');
   await pool.query('DELETE FROM tasks WHERE id=$1',[conflict]);
   await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
   await expect(activateManagedWorkspaceResume({pool,input:serial.input},serial.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0].status).toBe('blocked');
   await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
   const unsafe=JSON.parse(serial.input.report);unsafe.files=[{path:'src/example.js',sha256:'b'.repeat(64),mode:'100644'}];unsafe.workspace_inspection.clean=false;
   await expect(activateManagedWorkspaceResume({pool,input:{...serial.input,report:JSON.stringify(unsafe)}},serial.options)).rejects.toBeTruthy();
   const srResult=await activateManagedWorkspaceResume({pool,input:serial.input},serial.options);expect(srResult.status).toBe('confirmed');
   const srTask=(await pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0];
   expect(srTask).toEqual({status:'in_progress',claimed_by:serial.input.claimer});
  } finally {if(priorToken===undefined)delete process.env.KERNEL_FLEET_BRIDGE_TOKEN;else process.env.KERNEL_FLEET_BRIDGE_TOKEN=priorToken;
   await new Promise(resolve=>proxy.close(resolve));await new Promise(resolve=>server.close(resolve));}
 } finally {if(oldRoutes===undefined)delete process.env.DIRECTOR_PROJECT_ROUTES;else process.env.DIRECTOR_PROJECT_ROUTES=oldRoutes;
  if(oldWrite===undefined)delete process.env.DIRECTOR_INTAKE_WRITE;else process.env.DIRECTOR_INTAKE_WRITE=oldWrite;}
});
it('真实 PATCH 不能在预留启动的所有权临界区修改标题',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {registerTaskPatchRoute}=await import('../../routes/task-task-patch.js');
 const f=await fixture(),app=express(),router=express.Router();app.use(express.json());registerTaskPatchRoute(router,{pool,terminalStatuses:['completed','cancelled']});app.use('/tasks',router);
 let pending;const start=f.options.launch;
 f.options.launch=async args=>{
  pending=request(app).patch(`/tasks/${f.input.task_id}`).send({title:'修改后的标题'}).then(x=>x);
  expect(await Promise.race([pending.then(()=> 'written'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),50))])).toBe('waiting');
  return start(args);
 };
 const outcome=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(outcome.status).toBe('accepted');expect((await pending).status).toBe(200);
});

it('真实 PATCH 停止请求不能穿过预留启动临界区',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {registerTaskPatchRoute}=await import('../../routes/task-task-patch.js');
 const f=await fixture(),app=express(),router=express.Router();app.use(express.json());registerTaskPatchRoute(router,{pool,terminalStatuses:['completed','cancelled']});app.use('/tasks',router);
 let pending;const start=f.options.launch;
 f.options.launch=async args=>{
  pending=request(app).patch(`/tasks/${f.input.task_id}`).send({status:'blocked'}).then(x=>x);
  expect(await Promise.race([pending.then(()=> 'written'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),50))])).toBe('waiting');
  return start(args);
 };
 const outcome=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(outcome.status).toBe('accepted');expect((await pending).status).toBe(200);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
});

it('已核验干净工作区可用空文件清单，清单与工作区结论必须一致',async()=>{
 const f=await fixture(), report=JSON.parse(f.input.report);report.files=[];report.workspace_inspection.clean=true;f.input.report=JSON.stringify(report);
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('accepted');
 const event=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id])).rows[0].payload;
 expect(event.manifest.files).toEqual([]);
 const other=await fixture(),bad=JSON.parse(other.input.report);bad.files=[];other.input.report=JSON.stringify(bad);
 await expect(activateManagedWorkspaceResume({pool,input:other.input},other.options)).rejects.toBeTruthy();
});
it.each(['v1','pr'])('旧空退出授权后按 %s 续接并验证完整历史',async mode=>{
 const f=await fixture();
 if(mode==='pr') {
  const scope={status:'frozen',resolver:'director-cecelia-f1-v1',map_node:'F1',exact_paths:['src/example.js'],path_prefixes:[]};
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2::jsonb) WHERE id=$1",[f.input.task_id,scope]);
  await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2::jsonb) WHERE task_id=$1",[f.input.task_id,scope]);
  const report=JSON.parse(f.input.report);report.scope=scope;f.input.report=JSON.stringify(report);
 }
 const old={...f.input},oldIdentity={...f.identity};
 const oldResult=(await pool.query('SELECT result FROM tasks WHERE id=$1',[old.task_id])).rows[0].result;
 await pool.query("UPDATE tasks SET result=NULL WHERE id=$1",[old.task_id]);
 await pool.query("UPDATE task_runs SET result=result||'{\"artifacts\":[]}'::jsonb WHERE task_id=$1",[old.task_id]);
 const evidence=name=>({actor:old.authority_claimer,evidence:name,evidence_sha256:'c'.repeat(64)});
 const w={...evidence('workspace'),repo:oldIdentity.repo,branch:oldIdentity.branch,head:'a'.repeat(40),clean:true,path:'/isolated/worktree'};
 const l={...evidence('lineage'),task_id:old.task_id,run_id:old.run_id,claimer:old.claimer,claim_epoch:old.claim_epoch,verified:true};
 old.report=JSON.stringify({schema_version:'managed-resume-review/v1',task_id:old.task_id,run_id:old.run_id,claimer:old.claimer,
  claim_epoch:old.claim_epoch,approved_by:old.authority_claimer,verdict:'PASS',workspace_inspection:w,lineage_inspection:l,
  evidence_review:{actor:old.authority_claimer,result:'PASS',method:'sha256',entries:[w,l].map(x=>({ref:x.evidence,sha256:x.evidence_sha256,verified:true}))}});
 const {activateManagedResume}=await import('../../lib/managed-resume.js');
 expect((await activateManagedResume({pool,input:old},f.options)).status).toBe('activated');
 const run=randomUUID(),claimer='brain-tick-6';oldResult.coding_pathway_selection.actor=claimer;
 const row=(await pool.query(`UPDATE tasks SET status='blocked',executor_kind='external-worker',claimed_by=$2,
   claimed_at=date_trunc('second',now()-interval '5 minutes')+interval '192549 microseconds',blocked_reason='managed_coding_worker_exited',result=$4,
   payload=payload||jsonb_build_object('current_run_id',$3::text) WHERE id=$1 RETURNING claimed_at::text AS epoch`,
 [old.task_id,claimer,run,oldResult])).rows[0];
 const identity={...oldIdentity,run_id:run,account_id:'team2'},exit={...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:2,signal:null,
  claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at,error_message,context,result)
  VALUES($1,$2,'failed',now()-interval '4 minutes',now()-interval '3 minutes','managed_coding_worker_exited',$3,$4)`,
 [old.task_id,run,{coding_launch:{...identity,schema_version:'fleet-coding-start/v1',status:'accepted'}},{exit_code:2,managed_coding_exit:exit,artifacts:[]}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[old.task_id,exit]);
 const report=JSON.parse(f.input.report);Object.assign(report,{old_run_id:run,claimer,claim_epoch:row.epoch,files:[]});report.workspace_inspection.clean=true;
 const next={...f.input,run_id:run,claimer,claim_epoch:row.epoch,report:JSON.stringify(report)};
 const inspected=[];f.options.inspect=async id=>{inspected.push(id.run_id);return {...id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:id.run_id===run?2:1,signal:null};};
 const historical=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[old.task_id])).rows[0].payload;
 const forged=structuredClone(historical),badReport=JSON.parse(forged.report);badReport.workspace_inspection.actor='forged';forged.report=JSON.stringify(badReport);
 await pool.query("UPDATE task_events SET payload=$2 WHERE task_id=$1 AND event_type='managed_resume_activated'",[old.task_id,forged]);
 await expect(activateManagedWorkspaceResume({pool,input:next},f.options)).rejects.toBeTruthy();
 await pool.query("UPDATE task_events SET payload=$2 WHERE task_id=$1 AND event_type='managed_resume_activated'",[old.task_id,historical]);
 const result=await activateManagedWorkspaceResume({pool,input:next},f.options);expect(result.status).toBe('accepted');
 expect(inspected.filter(id=>id===old.run_id)).toHaveLength(2);expect(inspected.filter(id=>id===run)).toHaveLength(2);
 const task=(await pool.query('SELECT claimed_by,result,payload FROM tasks WHERE id=$1',[old.task_id])).rows[0];
 expect(task.claimed_by).toBe(claimer);expect(task.result.coding_pathway_selection).toEqual(oldResult.coding_pathway_selection);
 const event=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[old.task_id])).rows[0].payload;
 expect(event.manifest).toMatchObject({old_run_id:run,old_machine_id:'us-mac-m4',old_account_id:'team2',files:[]});
 expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[old.task_id])).rows[0].n).toBe(3);
 // A later independently reviewed attempt may follow the protected workspace reservation.
 const thirdIdentity={...oldIdentity,run_id:result.run_id},thirdExit={...thirdIdentity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:3,signal:null,
  claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query(`UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',
  result=$3 WHERE task_id=$1 AND run_id=$2`,[old.task_id,result.run_id,{exit_code:3,managed_coding_exit:thirdExit,artifacts:[]}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[old.task_id,thirdExit]);
 await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[old.task_id]);
 const report2=JSON.parse(next.report);report2.old_run_id=result.run_id;
 if(mode==='pr') {
  report2.pr={number:7563,head:'1'.repeat(40)};report2.workspace_inspection.head=report2.pr.head;
  f.options.readPrRemote=async()=>({repo:oldIdentity.repo,branch:oldIdentity.branch,base:report2.base_sha,number:7563,
   url:'https://github.com/perfectuser21/cecelia/pull/7563',head:report2.pr.head,main:'2'.repeat(40),merge_base:'3'.repeat(40),files:[{path:'src/example.js',status:'modified'}]});
  f.options.launch=async ({task,runId,beforeStart})=>{await beforeStart();return {...oldIdentity,task_id:task.id,run_id:runId,
   schema_version:'fleet-coding-inspect/v1',status:'running'};};
 }
 const finalInput={...next,run_id:result.run_id,report:JSON.stringify(report2)};
 f.options.inspect=async id=>({...id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:id.run_id===result.run_id?3:id.run_id===run?2:1,signal:null});
 const reserved=(await pool.query("SELECT id,payload,created_at FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[old.task_id])).rows[0];
 const forgedWorkspace=structuredClone(reserved.payload);forgedWorkspace.manifest.old_account_id='team3';
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[reserved.id,forgedWorkspace]);
 await expect(activateManagedWorkspaceResume({pool,input:finalInput},f.options)).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[reserved.id,reserved.payload]);
 const duplicate=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_workspace_resume_reserved',$2) RETURNING id",[old.task_id,reserved.payload])).rows[0];
 await expect(activateManagedWorkspaceResume({pool,input:finalInput},f.options)).rejects.toBeTruthy();
 await pool.query('DELETE FROM task_events WHERE id=$1',[duplicate.id]);
 await pool.query("UPDATE task_events SET created_at=now()+interval '1 minute' WHERE id=$1",[reserved.id]);
 await expect(activateManagedWorkspaceResume({pool,input:finalInput},f.options)).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET created_at=$2 WHERE id=$1',[reserved.id,reserved.created_at]);
 const final=await activateManagedWorkspaceResume({pool,input:finalInput},f.options);expect(final.status).toBe(mode==='pr'?'confirmed':'accepted');
 expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[old.task_id])).rows[0].n).toBe(2);
 expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[old.task_id])).rows[0].n).toBe(4);
 if(mode==='pr') {
  const fourthIdentity={...oldIdentity,run_id:final.run_id},fourthExit={...fourthIdentity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:4,signal:null,
   claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query(`UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2`,
   [old.task_id,final.run_id,{exit_code:4,managed_coding_exit:fourthExit,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[old.task_id,fourthExit]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[old.task_id]);
  const report3=JSON.parse(finalInput.report);report3.old_run_id=final.run_id;
  // The later independently reviewed run may bind a newer PR head and main.
  report3.pr.head='4'.repeat(40);report3.workspace_inspection.head=report3.pr.head;
  const oldRemote=f.options.readPrRemote;f.options.readPrRemote=async x=>({...await oldRemote(x),head:report3.pr.head,main:'5'.repeat(40)});
  const lastInput={...finalInput,run_id:final.run_id,report:JSON.stringify(report3)};
  f.options.inspect=async id=>({...id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:id.run_id===final.run_id?4:id.run_id===result.run_id?3:id.run_id===run?2:1,signal:null});
  const candidate={schema_version:1,stage:'candidate',task_id:old.task_id,current_run_id:final.run_id,actor:claimer,
   repo:oldIdentity.repo,pr_number:7563,pr_url:'https://github.com/perfectuser21/cecelia/pull/7563',head_sha:report3.pr.head,pr_state:'OPEN',merged:false};
  await pool.query("UPDATE tasks SET result=result||jsonb_build_object('ship_candidate',$2::jsonb),pr_url=$3,pr_status='open' WHERE id=$1",[old.task_id,candidate,candidate.pr_url]);
  const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let updated=false;
  const oldSnapshot=await f.options.readPrRemote(),updatedSnapshot={...oldSnapshot,head:'6'.repeat(40),merge_base:oldSnapshot.main};
  const actionReport=JSON.parse(lastInput.report);actionReport.expected_main=oldSnapshot.main;
  const actionInput={...lastInput,report:JSON.stringify(actionReport)};
  const actionOptions={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>updated?updatedSnapshot:oldSnapshot,
   submitUpdate:async()=>{updated=true;},readCommit:async()=>({sha:updatedSnapshot.head,parents:[oldSnapshot.head,oldSnapshot.main]}),isAncestor:async()=>true};
  for(const bad of [{...candidate,actor:'forged'},{...candidate,current_run_id:randomUUID()},{...candidate,head_sha:'8'.repeat(40)},
   {...candidate,pr_number:999},{...candidate,merged:true}]) {
   await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1",[old.task_id,bad]);
   await expect(updateManagedPrBranch({pool,input:actionInput},actionOptions)).rejects.toBeTruthy();expect(updated).toBe(false);
  }
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb),pr_status='closed' WHERE id=$1",[old.task_id,candidate]);
  await expect(updateManagedPrBranch({pool,input:actionInput},actionOptions)).rejects.toBeTruthy();
  await pool.query("UPDATE tasks SET pr_status='open',pr_url='https://github.com/perfectuser21/cecelia/pull/999' WHERE id=$1",[old.task_id]);
  await expect(updateManagedPrBranch({pool,input:actionInput},actionOptions)).rejects.toBeTruthy();
  await pool.query('UPDATE tasks SET pr_url=$2 WHERE id=$1',[old.task_id,candidate.pr_url]);
  const action=await updateManagedPrBranch({pool,input:actionInput},actionOptions);expect(action.status).toBe('verified');
  report3.old_checkout_head=oldSnapshot.head;report3.pr_update_action_id=action.proof.action_id;report3.pr.head=updatedSnapshot.head;
  lastInput.report=JSON.stringify(report3);f.options.readPrRemote=actionOptions.readPrRemote;
  expect((await activateManagedWorkspaceResume({pool,input:lastInput},f.options)).status).toBe('confirmed');
  const postCandidate=(await pool.query('SELECT pr_url,pr_status,result FROM tasks WHERE id=$1',[old.task_id])).rows[0];
  expect(postCandidate).toMatchObject({pr_url:candidate.pr_url,pr_status:'open',result:{ship_candidate:candidate}});
  const chain=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' ORDER BY created_at",[old.task_id])).rows.map(x=>x.payload.manifest.schema_version);
  expect(chain).toEqual(['managed-workspace-resume/v1','managed-workspace-resume/v2','managed-workspace-resume/v2']);
  const heads=(await pool.query("SELECT payload#>>'{manifest,pr,head}' AS head FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,schema_version}'='managed-workspace-resume/v2' ORDER BY created_at",[old.task_id])).rows.map(x=>x.head);
  expect(heads).toEqual(['1'.repeat(40),'6'.repeat(40)]);
 }
});
const inventory=()=>({schema_version:'worktree_inventory/v1',operator_verified:true,total:394,main:1,attached:393,kept:393,removed:0,
 reasons:{'非受管工作树':356,'存在开发锁或心跳':19,'缺少原单':8,'原单标记格式未知':8,'开发标记存在保留项或字段异常':2},
 list_sha256:'a9dad78732abea7a918b591a7a72945547dc6572ee3f8544eb1815fa9f6cf0ec',
 report_sha256:'df55181def03a2101c7d184b21fbff16c6ee7e835cda24c28de1f4b27c2a6303'});
it('只向隔离执行者传递操作者核验的结构化盘点事实',async()=>{
 const f=await fixture(),report=JSON.parse(f.input.report);report.operator_verified_inventory=inventory();f.input.report=JSON.stringify(report);
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('accepted');
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 const out=await readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true});
 expect(out.review_evidence.operator_verified_inventory).toEqual(inventory());expect(out.review_evidence.history_run_count).toBe(1);
 expect(out.review_evidence.latest_exit_code).toBe(1);expect(JSON.stringify(out)).not.toContain('/isolated/');
});
it.each(['sum','extra','negative','digest','reason','verification'])('盘点信息错误 %s 拒绝',async kind=>{
 const f=await fixture(),report=JSON.parse(f.input.report),value=inventory();
 if(kind==='sum')value.kept--;
 if(kind==='extra')value.path='/private/path';
 if(kind==='negative')value.removed=-1;
 if(kind==='digest')value.list_sha256='bad';
 if(kind==='reason')value.reasons['任意文本']=1;
 if(kind==='verification')value.operator_verified=false;
 report.operator_verified_inventory=value;f.input.report=JSON.stringify(report);
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
});
it('单一写口仅允许原认领预约与一次回执，回滚不留运行',async()=>{
 const {reserveManagedWorkspaceRun,recordManagedWorkspaceLaunch}=await import('../../lib/task-run.js');
 const f=await fixture(),run=randomUUID(),client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query("UPDATE tasks SET status='in_progress',payload=payload||jsonb_build_object('current_run_id',$2::text) WHERE id=$1",[f.input.task_id,run]);
  const args={taskId:f.input.task_id,runId:run,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch};
  await expect(reserveManagedWorkspaceRun({...args,claimer:'other'},{transactionClient:client})).rejects.toThrow('workspace_run_reservation_unconfirmed');
  await reserveManagedWorkspaceRun(args,{transactionClient:client});
  const receipt={schema_version:'fleet-coding-start/v1',status:'accepted',task_id:f.input.task_id,run_id:run,repo:f.identity.repo,branch:f.identity.branch};
  expect(await recordManagedWorkspaceLaunch({...args,claimer:'other',receipt},{transactionClient:client})).toBe(false);
  expect(await recordManagedWorkspaceLaunch({...args,receipt},{transactionClient:client})).toBe(true);
  expect(await recordManagedWorkspaceLaunch({...args,receipt},{transactionClient:client})).toBe(false);
  await client.query('ROLLBACK');
  expect((await pool.query('SELECT 1 FROM task_runs WHERE task_id=$1 AND run_id=$2',[f.input.task_id,run])).rowCount).toBe(0);
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
 }finally{await client.query('ROLLBACK');client.release();}
});
