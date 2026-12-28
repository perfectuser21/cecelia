import { randomUUID } from 'node:crypto';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';
import { createResumePgFixture } from './managed-workspace-resume-fixture.js';
const ctx=createResumePgFixture({prefix:'workspace_activate_',allowLoopback:true});let pool;beforeAll(async()=>{await ctx.setup();pool=ctx.getPool();});afterAll(()=>ctx.teardown());
const {fixture}=ctx;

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
