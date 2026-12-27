import { createHash,randomUUID } from 'node:crypto';
import { seedNoChange } from '../helpers/no-change-seed.js';
import pg from 'pg';
import { beforeAll,afterAll,it,expect,vi } from 'vitest';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';


const schema='workspace_pr_activate_'+randomUUID().replaceAll('-','');
let admin,pool;
beforeAll(async()=>{
 vi.stubGlobal('fetch',async()=>{throw Error('test network prohibited');});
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
async function prFixture() {
 const f=await fixture(),scope={status:'frozen',resolver:'director-cecelia-f1-v1',map_node:'F1',exact_paths:['src/example.js'],path_prefixes:[]};
 await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2::jsonb) WHERE id=$1",[f.input.task_id,scope]);
 await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2::jsonb) WHERE task_id=$1",[f.input.task_id,scope]);
 const report=JSON.parse(f.input.report);report.scope=scope;report.pr={number:7563,head:randomUUID().replaceAll('-','')+'1'.repeat(8)};report.files=[];report.workspace_inspection.clean=true;report.workspace_inspection.head=report.pr.head;f.input.report=JSON.stringify(report);
 const snapshot={repo:f.identity.repo,branch:f.identity.branch,base:report.base_sha,number:7563,url:'https://github.com/perfectuser21/cecelia/pull/7563',head:report.pr.head,main:'2'.repeat(40),merge_base:'3'.repeat(40),files:[{path:'src/example.js',status:'modified'}]};
 f.options.readPrRemote=async()=>structuredClone(snapshot);f.options.readRemote=async()=>{throw Error('zero-pr-reader-must-not-run');};
 return {...f,snapshot};
}
it('独立 PR 模式双次核验并绑定原单与远端 head',async()=>{
 const f=await prFixture();let calls=0;const original=f.options.readPrRemote;f.options.readPrRemote=async x=>{calls++;return original(x);};
 const before=(await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(result.status).toBe('accepted');expect(calls).toBeGreaterThanOrEqual(3);
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
 expect(task.claimed_by).toBe(before.claimed_by);expect(task.claimed_at).toEqual(before.claimed_at);expect(task.result).toEqual(before.result);
 expect(task.pr_url).toBeNull();expect(task.pr_status).toBeNull();expect(task.payload.base_sha).toBe(before.payload.base_sha);
 const event=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id])).rows[0].payload;
 expect(event.manifest.pr).toEqual(f.snapshot);
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 expect((await readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,readPrRemote:f.options.readPrRemote})).pr).toEqual(f.snapshot);
});
it.each(['head','pr','file','serial','stop','remote_drift','main_drift','task_pr','candidate'])('PR 模式遇到 %s 不预约',async kind=>{
 const f=await prFixture(), original=f.options.readPrRemote;
 if(kind==='head')f.options.readPrRemote=async()=>({...f.snapshot,head:'4'.repeat(40)});
 if(kind==='pr')f.options.readPrRemote=async()=>({...f.snapshot,number:999});
 if(kind==='file')f.options.readPrRemote=async()=>({...f.snapshot,files:[{path:'outside/file',status:'modified'}]});
 if(kind==='serial'){const p=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].payload;
  p.director_coding_scope={status:'serial',resolver:'director-exact-scope-v1',gap:'request_binding_missing',map_node:'F1'};
  await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1',[f.input.task_id,p]);
  await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_coding_scope}',$2::jsonb) WHERE task_id=$1",[f.input.task_id,p.director_coding_scope]);
  const report=JSON.parse(f.input.report);report.scope=p.director_coding_scope;report.files=[];report.workspace_inspection.clean=true;f.input.report=JSON.stringify(report);}
 if(kind==='task_pr')await pool.query("UPDATE tasks SET pr_url='https://github.com/perfectuser21/cecelia/pull/7563' WHERE id=$1",[f.input.task_id]);
 if(kind==='candidate')await pool.query("UPDATE tasks SET result=result||'{\"ship_candidate\":{}}'::jsonb WHERE id=$1",[f.input.task_id]);
 if(kind==='main_drift'){let calls=0;f.options.readPrRemote=async x=>(++calls===1?original(x):{...await original(x),main:'5'.repeat(40)});}
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);
 if(kind==='remote_drift'){let calls=0;f.options.readPrRemote=async x=>(++calls===1?original(x):{...await original(x),head:'4'.repeat(40)});}
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');expect(f.calls()).toBe(0);
});
it('PR manifest 读取时重新核对远端，HEAD 漂移失败关闭',async()=>{
 const f=await prFixture(),result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 await expect(readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,
  readPrRemote:async()=>({...f.snapshot,head:'4'.repeat(40)})})).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});
it('两代旧激活及既有 selection 可接入 v2，原历史不改写',async()=>{
 const f=await prFixture(),{activateManagedResume}=await import('../../lib/managed-resume.js');
 const selection=(await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result;
 await pool.query("UPDATE tasks SET result=NULL WHERE id=$1",[f.input.task_id]);
 const codes=new Map([[f.input.run_id,1]]);let current={...f.input};
 const inspect=async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:codes.get(identity.run_id),signal:null});
 for(let i=0;i<2;i++) {
  const evidence=name=>({actor:current.authority_claimer,evidence:name,evidence_sha256:'c'.repeat(64)});
  const w={...evidence('workspace'),repo:f.identity.repo,branch:f.identity.branch,head:'a'.repeat(40),clean:true,path:'/isolated/worktree'};
  const l={...evidence('lineage'),task_id:current.task_id,run_id:current.run_id,claimer:current.claimer,claim_epoch:current.claim_epoch,verified:true};
  const oldReport=JSON.stringify({schema_version:'managed-resume-review/v1',task_id:current.task_id,run_id:current.run_id,claimer:current.claimer,
   claim_epoch:current.claim_epoch,approved_by:current.authority_claimer,verdict:'PASS',workspace_inspection:w,lineage_inspection:l,
   evidence_review:{actor:current.authority_claimer,result:'PASS',method:'sha256',entries:[w,l].map(x=>({ref:x.evidence,sha256:x.evidence_sha256,verified:true}))}});
  expect((await activateManagedResume({pool,input:{...current,report:oldReport}},{...f.options,inspect,readRemote:async x=>({...x,branch_present:false})})).status).toBe('activated');
  const run=randomUUID(),claimer=`history-worker-${i}`,claimMinutes=i===0?7:4,startMinutes=i===0?6:3,endMinutes=i===0?5:2;
  const row=(await pool.query(`UPDATE tasks SET status='blocked',executor_kind='external-worker',claimed_by=$2,
   claimed_at=now()-($4::int*interval '1 minute'),blocked_reason='managed_coding_worker_exited',
   payload=payload||jsonb_build_object('current_run_id',$3::text) WHERE id=$1 RETURNING claimed_at::text epoch`,[current.task_id,claimer,run,claimMinutes])).rows[0];
  const identity={...f.identity,run_id:run,account_id:i===0?'team2':'team3'},exit={...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:i+2,signal:null,
   claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at,error_message,context,result)
   VALUES($1,$2,'failed',now()-($5::int*interval '1 minute'),now()-($6::int*interval '1 minute'),'managed_coding_worker_exited',$3,$4)`,
   [current.task_id,run,{coding_launch:{...identity,schema_version:'fleet-coding-start/v1',status:'accepted'}},{exit_code:i+2,managed_coding_exit:exit,artifacts:[]},startMinutes,endMinutes]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[current.task_id,exit]);
  codes.set(run,i+2);current={...current,run_id:run,claimer,claim_epoch:row.epoch};
 }
 selection.coding_pathway_selection.actor=current.claimer;
 await pool.query('UPDATE tasks SET result=$2 WHERE id=$1',[current.task_id,selection]);
 const before=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated' ORDER BY created_at",[current.task_id])).rows;
 expect(before).toHaveLength(2);
 const report=JSON.parse(f.input.report);Object.assign(report,{old_run_id:current.run_id,claimer:current.claimer,claim_epoch:current.claim_epoch});
 const result=await activateManagedWorkspaceResume({pool,input:{...current,report:JSON.stringify(report)}},{...f.options,inspect});
 expect(result.status).toBe('accepted');
 const after=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated' ORDER BY created_at",[current.task_id])).rows;
 expect(after).toEqual(before);
 const task=(await pool.query('SELECT claimed_by,result FROM tasks WHERE id=$1',[current.task_id])).rows[0];
 expect(task.claimed_by).toBe(current.claimer);expect(task.result.coding_pathway_selection).toEqual(selection.coding_pathway_selection);
});

it('受保护报告的 PR head 不可被事件投影和伪造远端共同替换',async()=>{
 const f=await prFixture(),result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 const {rows:[row]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 const payload=structuredClone(row.payload);payload.manifest.pr.head='4'.repeat(40);payload.remote.head='4'.repeat(40);
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[row.id,payload]);
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 await expect(readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,
  readPrRemote:async()=>({...f.snapshot,head:'4'.repeat(40)})})).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});
it('同一 PR 原单并发激活最多启动一次',async()=>{
 const f=await prFixture(),outcomes=await Promise.allSettled([0,1].map(()=>activateManagedWorkspaceResume({pool,input:f.input},f.options)));
 expect(outcomes.some(x=>x.status==='fulfilled')).toBe(true);expect(f.calls()).toBe(1);
 const rows=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id])).rows;
 expect(rows).toHaveLength(1);expect(rows[0].payload.manifest.schema_version).toBe('managed-workspace-resume/v2');
});
it('PR 启动回执不明时保留同一预留并拒绝重复启动',async()=>{
 const f=await prFixture();let calls=0;f.options.launch=async({beforeStart})=>{calls++;await beforeStart();throw Object.assign(Error('lost'),{dispatchUncertain:true});};
 const first=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(first.status).toBe('unknown');
 const replay=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(replay).toMatchObject({replay:true,run_id:first.run_id});expect(calls).toBe(1);
});
it('预约提交后启动前 PR 漂移保留未知占位且不进入 worker',async()=>{
 const f=await prFixture();let reads=0,spawned=0;
 f.options.readPrRemote=async()=>{reads++;return reads<3?structuredClone(f.snapshot):{...f.snapshot,head:'4'.repeat(40)};};
 f.options.launch=async({beforeStart})=>{await beforeStart();spawned++;return {};};
 const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(result.status).toBe('unknown');expect(spawned).toBe(0);
 expect((await pool.query('SELECT status,payload FROM tasks WHERE id=$1',[f.input.task_id])).rows[0]).toMatchObject({status:'in_progress',payload:{current_run_id:result.run_id}});
});

it('内部预约证明不依赖远端快照但拒绝失效租约',async()=>{
 const f=await prFixture(),result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 const {readManagedWorkspaceResumeReservation}=await import('../../lib/managed-workspace-resume-read.js');
 const read=()=>readManagedWorkspaceResumeReservation(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true});
 expect((await read()).pr).toEqual(f.snapshot);
 await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()+interval '1 hour')",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
 expect((await read()).pr).toEqual(f.snapshot);
 await pool.query("UPDATE task_leases SET claimed_at=claimed_at+interval '1 microsecond' WHERE task_id=$1",[f.input.task_id]);
 await expect(read()).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
 await pool.query("UPDATE task_leases SET claimed_at=$2::timestamptz,lease_until=now()-interval '1 second' WHERE task_id=$1",[f.input.task_id,f.input.claim_epoch]);
 await expect(read()).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
 await pool.query("UPDATE task_leases SET lease_until=now()+interval '1 hour',released_at=now() WHERE task_id=$1",[f.input.task_id]);
 await expect(read()).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
 await pool.query("UPDATE task_leases SET released_at=NULL WHERE task_id=$1",[f.input.task_id]);
 await pool.query('INSERT INTO task_leases SELECT * FROM task_leases WHERE task_id=$1',[f.input.task_id]);
 await expect(read()).rejects.toThrow('MANAGED_WORKSPACE_RESUME_UNCONFIRMED');
});

it('PR 同步预约只发送一次，超时后以双父和 main 祖先只读收敛',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0,updated=false;
 const next={...f.snapshot,head:'4'.repeat(40),merge_base:f.snapshot.main};
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(updated?next:f.snapshot),
  submitUpdate:async()=>{calls++;throw Error('lost response');},readCommit:async()=>({sha:next.head,parents:[f.snapshot.head,f.snapshot.main]}),
  isAncestor:async()=>true};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('pending');expect(calls).toBe(1);
 const resume=JSON.parse(f.input.report);delete resume.expected_main;
 await expect(activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(resume)}},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');expect(calls).toBe(1);
 updated=true;const result=await updateManagedPrBranch({pool,input:f.input},options);expect(result.status).toBe('verified');
 expect(result.proof).toMatchObject({old_head:f.snapshot.head,new_head:next.head,main:next.main});expect(calls).toBe(1);
 await expect(activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(resume)}},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
 const resumeReport=JSON.parse(f.input.report);delete resumeReport.expected_main;resumeReport.old_checkout_head=f.snapshot.head;
 resumeReport.pr_update_action_id=result.proof.action_id;resumeReport.pr.head=next.head;f.input.report=JSON.stringify(resumeReport);
 const activated=await activateManagedWorkspaceResume({pool,input:f.input},{...f.options,readPrRemote:async()=>structuredClone(next)});
 expect(activated.status).toBe('accepted');
 const {rows:[saved]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 expect(saved.payload.manifest).toMatchObject({old_checkout_head:f.snapshot.head,pr_updates:[result.proof],pr:next});
 const {rows:[verified]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_verified'",[f.input.task_id]);
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[verified.id,{...verified.payload,extra:'forged'}]);
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 await expect(readManagedWorkspaceResume(pool,f.input.task_id,activated.run_id,{checkAuthority:async()=>true,readPrRemote:async()=>next})).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[verified.id,verified.payload]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_update_rejected',$2)",[f.input.task_id,{schema_version:'managed-pr-update-rejected/v1',action_id:result.proof.action_id,task_id:f.input.task_id,old_run_id:f.input.run_id,repo:f.snapshot.repo,pr_number:f.snapshot.number,old_head:f.snapshot.head,http_status:403}]);
 await expect(readManagedWorkspaceResume(pool,f.input.task_id,activated.run_id,{checkAuthority:async()=>true,readPrRemote:async()=>next})).rejects.toBeTruthy();
});

it.each(['main','head','scope','stop'])('PR 更新前 %s 漂移不发送',async kind=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);
 const snapshot=structuredClone(f.snapshot);
 if(kind==='main')snapshot.main='6'.repeat(40);if(kind==='head')snapshot.head='6'.repeat(40);
 if(kind==='scope')snapshot.files=[{path:'outside/unauthorized',status:'modified'}];
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>snapshot,submitUpdate:async()=>{calls++;}};
 await expect(updateManagedPrBranch({pool,input:f.input},options)).rejects.toBeTruthy();expect(calls).toBe(0);
});
it('PR 更新后父节点不匹配或 main 不继承观测值时保持不确定',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let updated=false,calls=0,parents=[];
 const next={...f.snapshot,head:'4'.repeat(40),merge_base:f.snapshot.main};
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>updated?next:f.snapshot,
  submitUpdate:async()=>{calls++;updated=true;},readCommit:async()=>({sha:next.head,parents}),isAncestor:async()=>false};
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');
 parents=[f.snapshot.head,f.snapshot.main];expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');
 options.isAncestor=async({ancestor,head})=>ancestor===f.snapshot.main&&head===f.snapshot.main;
 options.readPrRemote=async()=>({...next,main:'7'.repeat(40)});
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');expect(calls).toBe(1);
});
it('已包含 main 时不调用 PR 更新',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>({...f.snapshot,merge_base:f.snapshot.main}),submitUpdate:async()=>{calls++;}};
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('up_to_date');expect(calls).toBe(0);
});
it('同一 PR 和旧 head 并发更新只提交一次',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>f.snapshot,submitUpdate:async()=>{calls++;}};
 const result=await Promise.allSettled([updateManagedPrBranch({pool,input:f.input},options),updateManagedPrBranch({pool,input:f.input},options)]);
 expect(result.some(x=>x.status==='fulfilled')).toBe(true);expect(calls).toBe(1);
 expect((await pool.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved'",[f.input.task_id])).rowCount).toBe(1);
});
it('同一旧工作区经两次授权 PR 更新后按完整有序回执续接',async()=>{
 const f=await prFixture(),r=JSON.parse(f.input.report);r.expected_main=f.snapshot.main;f.input.report=JSON.stringify(r);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let stage=0,calls=0;
 const h1='4'.repeat(40),h2='5'.repeat(40),m2='6'.repeat(40);
 const snapshots=[f.snapshot,{...f.snapshot,head:h1,merge_base:f.snapshot.main},
  {...f.snapshot,head:h1,main:m2,merge_base:f.snapshot.main}, {...f.snapshot,head:h2,main:m2,merge_base:m2}];
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(snapshots[stage]),
  submitUpdate:async()=>{calls++;stage++;},readCommit:async({head})=>({sha:head,parents:head===h1?[f.snapshot.head,f.snapshot.main]:[h1,m2]}),isAncestor:async()=>true};
 const one=await updateManagedPrBranch({pool,input:f.input},options);expect(one.status).toBe('verified');stage=2;
 const second=JSON.parse(f.input.report);second.old_checkout_head=f.snapshot.head;second.pr_update_action_id=one.proof.action_id;
 second.pr.head=h1;second.expected_main=m2;f.input.report=JSON.stringify(second);
 const two=await updateManagedPrBranch({pool,input:f.input},options);expect(two.status).toBe('verified');expect(calls).toBe(2);
 const final=JSON.parse(f.input.report);delete final.expected_main;final.pr_update_action_id=two.proof.action_id;final.pr.head=h2;f.input.report=JSON.stringify(final);
 const {rows:[event]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_verified' AND payload->>'action_id'=$2",[f.input.task_id,one.proof.action_id]);
 const forged={...event.payload,new_head:'8'.repeat(40)};await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,forged]);
 await expect(activateManagedWorkspaceResume({pool,input:f.input},{...f.options,readPrRemote:options.readPrRemote})).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,event.payload]);
 const run=await activateManagedWorkspaceResume({pool,input:f.input},{...f.options,readPrRemote:options.readPrRemote});expect(run.status).toBe('accepted');
 const {rows:[saved]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 expect(saved.payload.manifest.pr_updates).toEqual([one.proof,two.proof]);
});
it('同步真实内服路由要求凭据且不重发未知结果',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 let calls=0;const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;throw Error('lost');}};
 const old=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='workspace-token';
 try {const app=express().use(express.json()).use(createCodingMergeGateRouter({pool,managedPrUpdateOptions:options}));
  expect((await request(app).post('/managed-exit/update-pr-branch').send(f.input)).status).toBe(401);
  const missing=await request(app).get('/managed-exit/update-pr-branch').set('X-Internal-Token','workspace-token').query({task_id:f.input.task_id,old_head:f.snapshot.head});
  expect(missing.status).toBe(404);expect(missing.body.status).toBe('not_found');expect(calls).toBe(0);
  for(let n=0;n<2;n++){const res=await request(app).post('/managed-exit/update-pr-branch').set('X-Internal-Token','workspace-token').send(f.input);
   expect(res.status).toBe(202);expect(res.body.status).toBe('pending');}expect(calls).toBe(1);
  const status=await request(app).get('/managed-exit/update-pr-branch').set('X-Internal-Token','workspace-token').query({task_id:f.input.task_id,old_head:f.snapshot.head});
  expect(status.status).toBe(200);expect(status.body.status).toBe('pending');expect(calls).toBe(1);
 }finally{if(old===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=old;}
});
it('单次回执链超过 16 次仍可续接',async()=>{
 const f=await prFixture(),base=f.snapshot,report=JSON.parse(f.input.report),oldHead=base.head;
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let index=0,submissions=0;
 const head=i=>i===0?oldHead:i.toString(16).padStart(40,'0'),main=i=>(i+100).toString(16).padStart(40,'0');
 let snapshot={...base,head:head(0),main:main(0)};
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(snapshot),
  submitUpdate:async()=>{submissions++;snapshot={...snapshot,head:head(index+1),merge_base:snapshot.main};},
  readCommit:async({head:current})=>({sha:current,parents:[head(index),main(index)]}),isAncestor:async()=>true};
 const proofs=[];
 for(index=0;index<17;index++) {
  snapshot={...snapshot,main:main(index),merge_base:base.merge_base};report.pr.head=head(index);report.expected_main=main(index);
  if(index){report.old_checkout_head=oldHead;report.pr_update_action_id=proofs.at(-1).action_id;}
  f.input.report=JSON.stringify(report);const out=await updateManagedPrBranch({pool,input:f.input},options);
  expect(out.status).toBe('verified');proofs.push(out.proof);
 }
 delete report.expected_main;report.pr.head=head(17);report.old_checkout_head=oldHead;report.pr_update_action_id=proofs.at(-1).action_id;
 f.input.report=JSON.stringify(report);const result=await activateManagedWorkspaceResume({pool,input:f.input},{...f.options,readPrRemote:options.readPrRemote});
 expect(result.status).toBe('accepted');const {rows:[row]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 expect(row.payload.manifest.pr_updates).toEqual(proofs);expect(submissions).toBe(17);
});
it('PR 更新发送临界区与真实任务停止写入串行',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {registerTaskPatchRoute}=await import('../../routes/task-task-patch.js'),{updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const app=express(),router=express.Router();app.use(express.json());registerTaskPatchRoute(router,{pool,terminalStatuses:['completed','cancelled']});app.use('/tasks',router);
 let pending;const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{
  pending=request(app).patch(`/tasks/${f.input.task_id}`).send({status:'blocked'}).then(x=>x);
  expect(await Promise.race([pending.then(()=> 'written'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),50))])).toBe('waiting');
 }};
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');expect((await pending).status).toBe(200);
});
it('更新完成前主干再推进时确认原双父并单独授权追平',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report),m1=f.snapshot.main,m2='7'.repeat(40),h1='8'.repeat(40),h2='9'.repeat(40);
 report.expected_main=m1;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let stage=0,calls=0;
 const snapshots=[f.snapshot,{...f.snapshot,head:h1,main:m2,merge_base:m1},{...f.snapshot,head:h2,main:m2,merge_base:m2}];
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(snapshots[stage]),
  submitUpdate:async()=>{calls++;stage++;},readCommit:async({head})=>({sha:head,parents:head===h1?[f.snapshot.head,m1]:[h1,m2]}),
  isAncestor:async({ancestor,head})=>(ancestor===head)||(ancestor===m1&&head===m2)};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('verified');expect(first.proof.main).toBe(m1);
 report.pr.head=h1;report.old_checkout_head=f.snapshot.head;report.pr_update_action_id=first.proof.action_id;delete report.expected_main;
 const staleInput={...f.input,report:JSON.stringify(report)};
 await expect(activateManagedWorkspaceResume({pool,input:staleInput},{...f.options,readPrRemote:options.readPrRemote})).rejects.toBeTruthy();
 report.expected_main=m2;f.input.report=JSON.stringify(report);const second=await updateManagedPrBranch({pool,input:f.input},options);
 expect(second.status).toBe('verified');expect(second.proof.main).toBe(m2);expect(calls).toBe(2);
 delete report.expected_main;report.pr.head=h2;report.pr_update_action_id=second.proof.action_id;f.input.report=JSON.stringify(report);
 const result=await activateManagedWorkspaceResume({pool,input:f.input},{...f.options,readPrRemote:options.readPrRemote});expect(result.status).toBe('accepted');
});
it.each(['open','ci_pending','ci_failed','ci_passed'])('已核实 OPEN PR 接受任务状态 %s 并保留状态',async status=>{
 const f=await prFixture();await pool.query('UPDATE tasks SET pr_url=$2,pr_status=$3 WHERE id=$1',[f.input.task_id,f.snapshot.url,status]);
 const outcome=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(outcome.status).toBe('accepted');
 const {rows:[task]}=await pool.query('SELECT pr_url,pr_status FROM tasks WHERE id=$1',[f.input.task_id]);
 expect(task).toEqual({pr_url:f.snapshot.url,pr_status:status});
});
it.each(['merged','closed','unknown'])('非活动 PR 状态 %s 拒绝续接',async status=>{
 const f=await prFixture();await pool.query('UPDATE tasks SET pr_url=$2,pr_status=$3 WHERE id=$1',[f.input.task_id,f.snapshot.url,status]);
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
});
it('CI 状态下远端 PR 未核实或 URL 不一致时拒绝续接',async()=>{
 const f=await prFixture();await pool.query("UPDATE tasks SET pr_url=$2,pr_status='ci_passed' WHERE id=$1",[f.input.task_id,f.snapshot.url]);
 const closed={...f.options,readPrRemote:async()=>{throw Error('PR_NOT_OPEN');}};
 await expect(activateManagedWorkspaceResume({pool,input:f.input},closed)).rejects.toBeTruthy();
 await pool.query("UPDATE tasks SET pr_url='https://github.com/perfectuser21/cecelia/pull/999' WHERE id=$1",[f.input.task_id]);
 await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();expect(f.calls()).toBe(0);
});
it.each(['ci_pending','ci_failed','ci_passed'])('PR %s 时受保护同步使用同一 OPEN PR',async status=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 await pool.query('UPDATE tasks SET pr_url=$2,pr_status=$3 WHERE id=$1',[f.input.task_id,f.snapshot.url,status]);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;}};
 expect((await updateManagedPrBranch({pool,input:f.input},options)).status).toBe('pending');expect(calls).toBe(1);
 const {rows:[task]}=await pool.query('SELECT pr_url,pr_status FROM tasks WHERE id=$1',[f.input.task_id]);
 expect(task).toEqual({pr_url:f.snapshot.url,pr_status:status});
});
it.each([403,422])('明确 %s 拒绝可凭新批准重试，同次重放不再发送',async httpStatus=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch,readManagedPrUpdateStatus}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;return {status:'rejected',http_status:httpStatus};}};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('rejected');
 expect(first.http_status).toBe(httpStatus);expect((await updateManagedPrBranch({pool,input:f.input},options)).action_id).toBe(first.action_id);expect(calls).toBe(1);
 expect((await readManagedPrUpdateStatus(pool,{taskId:f.input.task_id,actionId:first.action_id})).status).toBe('rejected');
 report.retry_of_action_id=first.action_id;const next={...f.input,report:JSON.stringify(report)};
 const second=await updateManagedPrBranch({pool,input:next},options);expect(second.status).toBe('rejected');expect(second.action_id).not.toBe(first.action_id);expect(calls).toBe(2);
 const states=await readManagedPrUpdateStatus(pool,{taskId:f.input.task_id,oldHead:f.snapshot.head});
 expect(states.actions.map(x=>x.action_id)).toEqual([first.action_id,second.action_id]);expect(states.actions.every(x=>x.status==='rejected')).toBe(true);
});
it('结果未知的预约阻止任何新批准重发',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;throw Error('lost');}};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('pending');report.retry_of_action_id=first.action_id;
 await expect(updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options)).rejects.toBeTruthy();expect(calls).toBe(1);
});
it('拒绝后明确批准同 HEAD 并成功同步，旧拒绝不阻断续接',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0,updated=false;
 const next={...f.snapshot,head:'4'.repeat(40),merge_base:f.snapshot.main};
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>updated?next:f.snapshot,
  submitUpdate:async()=>{calls++;if(calls===1)return {status:'rejected',http_status:403};updated=true;return {status:'submitted'};},
  readCommit:async()=>({sha:next.head,parents:[f.snapshot.head,f.snapshot.main]}),isAncestor:async()=>true};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('rejected');
 report.retry_of_action_id=first.action_id;const retry={...f.input,report:JSON.stringify(report)};
 const second=await updateManagedPrBranch({pool,input:retry},options);expect(second.status).toBe('verified');expect(calls).toBe(2);
 delete report.expected_main;delete report.retry_of_action_id;report.old_checkout_head=f.snapshot.head;
 report.pr_update_action_id=second.proof.action_id;report.pr.head=next.head;
 const outcome=await activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(report)}},{...f.options,readPrRemote:options.readPrRemote});
 expect(outcome.status).toBe('accepted');
});
it('已拒绝动作的新批准须匹配旧 HEAD、原任务运行身份并且并发只发送一次',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;return {status:'rejected',http_status:422};}};
 const first=await updateManagedPrBranch({pool,input:f.input},options);report.retry_of_action_id=first.action_id;
 const bad={...report,pr:{...report.pr,head:'f'.repeat(40)}};bad.workspace_inspection={...bad.workspace_inspection,head:bad.pr.head};
 await expect(updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(bad)}},options)).rejects.toBeTruthy();
 await expect(updateManagedPrBranch({pool,input:{...f.input,claimer:'forged',report:JSON.stringify(report)}},options)).rejects.toBeTruthy();
 await expect(updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify({...report,approved_by:'forged'})}},options)).rejects.toBeTruthy();expect(calls).toBe(1);
 const retry={...f.input,report:JSON.stringify(report)},r=await Promise.allSettled([updateManagedPrBranch({pool,input:retry},options),updateManagedPrBranch({pool,input:retry},options)]);
 expect(r.some(x=>x.status==='fulfilled'&&x.value.status==='rejected')).toBe(true);expect(calls).toBe(2);
});
it('收到明确拒绝后回执落账失败仍保持 pending 且绝不重发',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch,readManagedPrUpdateStatus}=await import('../../lib/managed-pr-update.js');let calls=0;
 const flaky={connect:async()=>{const client=await pool.connect();return {query:(sql,args)=>{
  if(typeof sql==='string'&&sql.includes("INSERT INTO task_events")&&sql.includes('managed_pr_update_rejected'))throw Error('fixture write failure');
  return client.query(sql,args);},release:()=>client.release()};}};
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;return {status:'rejected',http_status:403};}};
 const first=await updateManagedPrBranch({pool:flaky,input:f.input},options);expect(first.status).toBe('pending');
 const again=await updateManagedPrBranch({pool,input:f.input},options);expect(again.status).toBe('pending');expect(calls).toBe(1);
 expect((await readManagedPrUpdateStatus(pool,{taskId:f.input.task_id,actionId:first.action_id})).status).toBe('pending');
});
it('原动作明确拒绝不阻挡续接，但伪造或未知回执不能跳过',async()=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const result=await updateManagedPrBranch({pool,input:f.input},{...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>({status:'rejected',http_status:403})});
 const {rows:[event]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_rejected'",[f.input.task_id]);
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,{...event.payload,http_status:500}]);
 delete report.expected_main;const resume={...f.input,report:JSON.stringify(report)};
 await expect(activateManagedWorkspaceResume({pool,input:resume},f.options)).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,event.payload]);
 expect((await activateManagedWorkspaceResume({pool,input:resume},f.options)).status).toBe('accepted');expect(result.status).toBe('rejected');
});
it('只读状态路由区分同 HEAD 多次拒绝与后续 pending 且从不发送',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js'),{updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;if(calls===1)return {status:'rejected',http_status:422};throw Error('lost');}};
 const first=await updateManagedPrBranch({pool,input:f.input},options);report.retry_of_action_id=first.action_id;
 const second=await updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(second.status).toBe('pending');
 const prior=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='workspace-token';
 try{const app=express().use(createCodingMergeGateRouter({pool,managedPrUpdateOptions:options}));
  const endpoint='/managed-exit/update-pr-branch';expect((await request(app).get(endpoint).query({task_id:f.input.task_id,old_head:f.snapshot.head})).status).toBe(401);
  const response=await request(app).get(endpoint).set('X-Internal-Token','workspace-token').query({task_id:f.input.task_id,old_head:f.snapshot.head});
  expect(response.status).toBe(200);expect(response.body.status).toBe('pending');
  expect(response.body.actions.map(x=>x.status)).toEqual(['rejected','pending']);expect(calls).toBe(2);
 }finally{if(prior===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=prior;}
});
it.each(['reservation_extra','request_bytes','request_hash','retry_link','reservation_actor','rehashed_identity','rehashed_retry','orphan_run','rejection_extra','rejection_identity'])('拒绝记录 %s 畸形时不能新批准或放行续接',async kind=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');let calls=0;
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>{calls++;return {status:'rejected',http_status:403};}};
 const first=await updateManagedPrBranch({pool,input:f.input},options);expect(first.status).toBe('rejected');
 const {rows:[reserved]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved'",[f.input.task_id]);
 const {rows:[rejected]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_rejected'",[f.input.task_id]);
 const badR=structuredClone(reserved.payload),badE=structuredClone(rejected.payload);
 if(kind==='reservation_extra')badR.extra='forged';if(kind==='request_bytes')badR.request_json+=' ';
 if(kind==='request_hash')badR.request_sha256='0'.repeat(64);if(kind==='retry_link')badR.retry_of_action_id=randomUUID();
 if(kind==='reservation_actor')badR.claimed_by='forged';if(kind==='rejection_extra')badE.extra='forged';
 if(kind==='rehashed_identity'||kind==='rehashed_retry') {const original=JSON.parse(badR.request_json),review=JSON.parse(original.report);
  if(kind==='rehashed_identity')review.pr.head='0'.repeat(40);else {review.retry_of_action_id=randomUUID();badR.retry_of_action_id=review.retry_of_action_id;}
  original.report=JSON.stringify(review);badR.request_json=JSON.stringify(original);badR.request_sha256=createHash('sha256').update(badR.request_json).digest('hex');}

 if(kind==='orphan_run'){const missing=randomUUID(),original=JSON.parse(badR.request_json),review=JSON.parse(original.report);
  original.run_id=missing;review.old_run_id=missing;original.report=JSON.stringify(review);badR.old_run_id=missing;badE.old_run_id=missing;
  badR.request_json=JSON.stringify(original);badR.request_sha256=createHash('sha256').update(badR.request_json).digest('hex');}
 if(kind==='rejection_identity')badE.old_head='0'.repeat(40);
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[reserved.id,badR]);
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[rejected.id,badE]);
 report.retry_of_action_id=first.action_id;await expect(updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options)).rejects.toBeTruthy();
 delete report.retry_of_action_id;delete report.expected_main;
 await expect(activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(report)}},f.options)).rejects.toBeTruthy();expect(calls).toBe(1);
});
it.each(['linear','fork','multiple_roots','duplicate_hash','cycle','pending'])('同一 HEAD 的 %s 审批账本严格校验后续接',async kind=>{
 const f=await prFixture(),report=JSON.parse(f.input.report);report.expected_main=f.snapshot.main;f.input.report=JSON.stringify(report);
 const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const options={...f.options,checkBlockedProject:async()=>true,submitUpdate:async()=>({status:'rejected',http_status:403})};
 const first=await updateManagedPrBranch({pool,input:f.input},options);report.retry_of_action_id=first.action_id;
 const second=await updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options);
 const {rows:[child]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved' AND payload->>'action_id'=$2",[f.input.task_id,second.action_id]);
 const {rows:[rejection]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_rejected' AND payload->>'action_id'=$2",[f.input.task_id,second.action_id]);
 if(kind==='pending')await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_rejected' AND payload->>'action_id'=$2",[f.input.task_id,second.action_id]);
 if(kind==='cycle'){const {rows:[root]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved' AND payload->>'action_id'=$2",[f.input.task_id,first.action_id]);
  const copy=structuredClone(root.payload),original=JSON.parse(copy.request_json),review=JSON.parse(original.report);review.retry_of_action_id=second.action_id;
  original.report=JSON.stringify(review);copy.retry_of_action_id=second.action_id;copy.request_json=JSON.stringify(original);copy.request_sha256=createHash('sha256').update(copy.request_json).digest('hex');
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[root.id,copy]);}
 if(['fork','multiple_roots','duplicate_hash'].includes(kind)) {
  const copy=structuredClone(child.payload),newId=randomUUID();copy.action_id=newId;
  if(kind!=='duplicate_hash') {const input=JSON.parse(copy.request_json),review=JSON.parse(input.report);
   review.workspace_inspection.evidence_sha256='9'.repeat(64);
   if(kind==='multiple_roots'){delete review.retry_of_action_id;delete copy.retry_of_action_id;}
   input.report=JSON.stringify(review);copy.request_json=JSON.stringify(input);copy.request_sha256=createHash('sha256').update(copy.request_json).digest('hex');}
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_update_reserved',$2),($1,'managed_pr_update_rejected',$3)",[f.input.task_id,copy,{...rejection.payload,action_id:newId}]);
 }
 delete report.expected_main;delete report.retry_of_action_id;const input={...f.input,report:JSON.stringify(report)};
 if(kind==='linear')expect((await activateManagedWorkspaceResume({pool,input},f.options)).status).toBe('accepted');
 else await expect(activateManagedWorkspaceResume({pool,input},f.options)).rejects.toBeTruthy();
});
