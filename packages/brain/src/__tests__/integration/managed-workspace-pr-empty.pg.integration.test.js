import { createHash,randomUUID } from 'node:crypto';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';
import { createResumePgFixture } from './managed-workspace-resume-fixture.js';
const ctx=createResumePgFixture({prefix:'workspace_pr_empty_',allowLoopback:false});let pool;beforeAll(async()=>{await ctx.setup();pool=ctx.getPool();});afterAll(()=>ctx.teardown());
const {prFixture}=ctx;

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
async function emptyRestoreFixture({updated=false}={}){
 const f=await prFixture(),source=f.input.run_id;
 if(updated){const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js'),review=JSON.parse(f.input.report),oldHead=f.snapshot.head;
  review.expected_main=f.snapshot.main;f.input.report=JSON.stringify(review);let changed=false;
  const next={...f.snapshot,head:randomUUID().replaceAll('-','')+'b'.repeat(8),merge_base:f.snapshot.main};
  const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>changed?next:f.snapshot,
   submitUpdate:async()=>{changed=true;},readCommit:async()=>({sha:next.head,parents:[oldHead,f.snapshot.main]}),isAncestor:async()=>true};
  const action=await updateManagedPrBranch({pool,input:f.input},options);expect(action.status).toBe('verified');
  delete review.expected_main;review.old_checkout_head=oldHead;review.pr_update_action_id=action.proof.action_id;review.pr.head=next.head;
  f.input.report=JSON.stringify(review);f.snapshot=next;f.options.readPrRemote=async()=>structuredClone(next);
 }
 const first=await activateManagedWorkspaceResume({pool,input:f.input},f.options),latest=first.run_id;
 const exit={...f.identity,run_id:latest,account_id:'team2',schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:2,signal:null,
  claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',context=jsonb_set(context,'{coding_launch,account_id}',to_jsonb('team2'::text)),result=$3 WHERE task_id=$1 AND run_id=$2",[f.input.task_id,latest,{exit_code:2,managed_coding_exit:exit,artifacts:[]}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[f.input.task_id,exit]);
 await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.input.task_id]);
 const report=JSON.parse(f.input.report);report.old_run_id=latest;
 report.restore_failure_evidence={schema_version:'managed-restore-failure-evidence/v1',run_id:latest,source_run_id:source,actor:f.input.authority_claimer,
  phase:'workspace_restore',model_started:false,output_produced:false,workspace_clean:true,workspace_head:report.base_sha,evidence_sha256:'7'.repeat(64)};
 const input={...f.input,run_id:latest,report:JSON.stringify(report)};
 const options={...f.options,inspect:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:identity.run_id===latest?2:1,signal:null})};
 return {...f,input,options,source,latest};
}
it('原单恢复阶段空失败可引用唯一上游 v2 来源而保留最新 run 身份',async()=>{
 const f=await emptyRestoreFixture(),result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('accepted');
 const {rows:[row]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 expect(row.payload.manifest).toMatchObject({schema_version:'managed-workspace-resume/v3',old_run_id:f.latest,source_run_id:f.source,
  old_machine_id:'us-mac-m4',old_account_id:'team2',source_machine_id:'us-mac-m4',source_account_id:'team1',pr:f.snapshot});
});
it.each(['actor','phase','started','output','dirty','head','source','extra','candidate','lease','stop','pr_drift','source_receipt','source_reservation','duplicate_source','other_run','source_live'])('恢复失败证据 %s 不可信时拒绝 v3',async kind=>{
 const f=await emptyRestoreFixture(),report=JSON.parse(f.input.report),e=report.restore_failure_evidence;
 if(kind==='actor')e.actor='forged';if(kind==='phase')e.phase='model';if(kind==='started')e.model_started=true;
 if(kind==='output')e.output_produced=true;if(kind==='dirty')e.workspace_clean=false;if(kind==='head')e.workspace_head='8'.repeat(40);
 if(kind==='source')e.source_run_id=randomUUID();if(kind==='extra')e.path='/private';
 if(kind==='candidate')await pool.query("UPDATE tasks SET result=result||'{\"ship_candidate\":{}}'::jsonb WHERE id=$1",[f.input.task_id]);
 if(kind==='lease')await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3::timestamptz,'claim',now()+interval '1 hour')",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);
 if(kind==='pr_drift')f.options.readPrRemote=async()=>({...f.snapshot,head:'8'.repeat(40)});
 if(kind==='source_receipt')await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,account_id}',to_jsonb('team6'::text)) WHERE task_id=$1 AND run_id=$2",[f.input.task_id,f.source]);
 if(kind==='source_reservation')await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,old_account_id}',to_jsonb('team6'::text)) WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 if(kind==='duplicate_source')await pool.query("INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 if(kind==='other_run')await pool.query("INSERT INTO task_runs(task_id,run_id,status,started_at,context,result) VALUES($1,$2,'running',now(),'{}','{}')",[f.input.task_id,randomUUID()]);
 if(kind==='source_live')f.options.readOwners=async()=>({ok:true,ids:new Set(),runs:new Set([f.source])});
 f.input.report=JSON.stringify(report);await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
});
it('v3 复用来源 run 的真实受保护 PR 更新回执，并在 GET 重新验证',async()=>{
 const f=await emptyRestoreFixture({updated:true}),result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);
 expect(result.status).toBe('accepted');
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 const manifest=await readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,readPrRemote:f.options.readPrRemote});
 expect(manifest).toMatchObject({schema_version:'managed-workspace-resume/v3',old_run_id:f.latest,source_run_id:f.source,pr:f.snapshot});
 expect(manifest.pr_updates).toHaveLength(1);expect(manifest.pr_updates[0].old_run_id).toBe(f.source);expect(manifest.source_main).toBe(f.snapshot.main);
 const {rows:[event]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 const forged=structuredClone(event.payload);forged.manifest.source_main='0'.repeat(40);await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,forged]);
 await expect(readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,readPrRemote:f.options.readPrRemote})).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,event.payload]);
 await pool.query("UPDATE tasks SET result=result||jsonb_build_object('ship_candidate',$2::jsonb) WHERE id=$1",[f.input.task_id,{task_id:f.input.task_id,current_run_id:result.run_id,actor:f.input.claimer}]);
 const {readManagedWorkspaceResumeReservation}=await import('../../lib/managed-workspace-resume-read.js');
 expect((await readManagedWorkspaceResumeReservation(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true})).schema_version).toBe('managed-workspace-resume/v3');
});
it('v3 后失败可按普通 v2 续接并重验完整历史',async()=>{
 const f=await emptyRestoreFixture(),third=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(third.status).toBe('accepted');
 const exit={...f.identity,run_id:third.run_id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:3,signal:null,
  claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[f.input.task_id,third.run_id,{exit_code:3,managed_coding_exit:exit,artifacts:[]}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[f.input.task_id,exit]);
 await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.input.task_id]);
 const report=JSON.parse(f.input.report);delete report.restore_failure_evidence;report.old_run_id=third.run_id;
 const options={...f.options,inspect:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:identity.run_id===third.run_id?3:identity.run_id===f.latest?2:1,signal:null})};
 const fourth=await activateManagedWorkspaceResume({pool,input:{...f.input,run_id:third.run_id,report:JSON.stringify(report)}},options);
 expect(fourth.status).toBe('accepted');
});
it('v3 上游 HEAD 不变且旧 main 为当前 main 祖先时接受主干前进',async()=>{
 const f=await emptyRestoreFixture({updated:true}),next={...f.snapshot,main:'9'.repeat(40),merge_base:'3'.repeat(40)};
 const options={...f.options,readPrRemote:async()=>structuredClone(next),isAncestor:async({ancestor,head})=>ancestor===f.snapshot.main&&head===next.main};
 const result=await activateManagedWorkspaceResume({pool,input:f.input},options);expect(result.status).toBe('accepted');
 const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
 const manifest=await readManagedWorkspaceResume(pool,f.input.task_id,result.run_id,{checkAuthority:async()=>true,readPrRemote:options.readPrRemote,isAncestor:options.isAncestor});
 expect(manifest.source_main).toBe(f.snapshot.main);expect(manifest.pr.main).toBe(next.main);
});
it('v3 先在最新失败 run 上受保护更新 PR，再按混合来源证明启动',async()=>{
 const f=await emptyRestoreFixture({updated:true}),{updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const m2='9'.repeat(40),h2='8'.repeat(40),before={...f.snapshot,main:m2,merge_base:'3'.repeat(40)},after={...before,head:h2,merge_base:m2};let updated=false;
 const report=JSON.parse(f.input.report);report.expected_main=m2;const actionInput={...f.input,report:JSON.stringify(report)};
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(updated?after:before),
  submitUpdate:async()=>{updated=true;},readCommit:async()=>({sha:h2,parents:[before.head,m2]}),isAncestor:async()=>true};
 const action=await updateManagedPrBranch({pool,input:actionInput},options);expect(action.status).toBe('verified');
 delete report.expected_main;report.pr.head=h2;report.pr_update_action_id=action.proof.action_id;const input={...f.input,report:JSON.stringify(report)};
 const result=await activateManagedWorkspaceResume({pool,input},options);expect(result.status).toBe('accepted');
 const {rows:[row]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 expect(row.payload.manifest.pr_updates.map(x=>x.old_run_id)).toEqual([f.source,f.latest]);
 const exit={...f.identity,run_id:result.run_id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:3,signal:null,
  claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[f.input.task_id,result.run_id,{exit_code:3,managed_coding_exit:exit,artifacts:[]}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[f.input.task_id,exit]);
 await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.input.task_id]);
 delete report.restore_failure_evidence;delete report.old_checkout_head;delete report.pr_update_action_id;report.old_run_id=result.run_id;report.workspace_inspection.head=h2;
 options.inspect=async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:identity.run_id===result.run_id?3:identity.run_id===f.latest?2:1,signal:null});
 const {rows:[v3]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 const badV3=structuredClone(v3.payload);badV3.manifest.source_main='0'.repeat(40);await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[v3.id,badV3]);
 await expect(activateManagedWorkspaceResume({pool,input:{...f.input,run_id:result.run_id,report:JSON.stringify(report)}},options)).rejects.toBeTruthy();
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[v3.id,v3.payload]);
 expect((await activateManagedWorkspaceResume({pool,input:{...f.input,run_id:result.run_id,report:JSON.stringify(report)}},options)).status).toBe('accepted');
});
it.each(['non_ancestor','main_drift','wrong_pr','source_proof_tamper'])('v3 主干演进 %s 失败关闭',async kind=>{
 const f=await emptyRestoreFixture({updated:true}),next={...f.snapshot,main:'9'.repeat(40),merge_base:'3'.repeat(40)};let reads=0;
 const options={...f.options,readPrRemote:async()=>{reads++;return {...next,...(kind==='main_drift'&&reads>1?{main:'8'.repeat(40)}:{}),...(kind==='wrong_pr'?{number:999}: {})};},
  isAncestor:async()=>kind!=='non_ancestor'};
 if(kind==='source_proof_tamper')await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{main}',to_jsonb('7'::text)) WHERE task_id=$1 AND event_type='managed_pr_update_verified'",[f.input.task_id]);
 await expect(activateManagedWorkspaceResume({pool,input:f.input},options)).rejects.toBeTruthy();
});
it('v3 原 PR 无更新回执时，可先在最新 run 追加首个受保护更新',async()=>{
 const f=await emptyRestoreFixture(),{updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const m2='9'.repeat(40),h2='8'.repeat(40),before={...f.snapshot,main:m2},after={...before,head:h2,merge_base:m2};let updated=false;
 const report=JSON.parse(f.input.report);report.expected_main=m2;const options={...f.options,checkBlockedProject:async()=>true,
  readPrRemote:async()=>structuredClone(updated?after:before),submitUpdate:async()=>{updated=true;},readCommit:async()=>({sha:h2,parents:[before.head,m2]}),isAncestor:async()=>true};
 const action=await updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(action.status).toBe('verified');
 delete report.expected_main;report.old_checkout_head=f.snapshot.head;report.pr.head=h2;report.pr_update_action_id=action.proof.action_id;
 const result=await activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(result.status).toBe('accepted');
 const {rows:[row]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 expect(row.payload.manifest.pr_updates.map(x=>x.old_run_id)).toEqual([f.latest]);
});
it('v3 可在同一最新失败 run 多轮追 main 并保持来源前缀',async()=>{
 const f=await emptyRestoreFixture({updated:true}),{updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
 const m2='9'.repeat(40),m3='7'.repeat(40),h2=randomUUID().replaceAll('-','')+'8'.repeat(8),h3=randomUUID().replaceAll('-','')+'6'.repeat(8);let stage=0;
 const snapshots=[{...f.snapshot,main:m2}, {...f.snapshot,head:h2,main:m2,merge_base:m2},
  {...f.snapshot,head:h2,main:m3,merge_base:m2}, {...f.snapshot,head:h3,main:m3,merge_base:m3}];
 const options={...f.options,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(snapshots[stage]),
  submitUpdate:async()=>{stage++;},readCommit:async({head})=>({sha:head,parents:head===h2?[f.snapshot.head,m2]:[h2,m3]}),isAncestor:async()=>true};
 const report=JSON.parse(f.input.report);report.expected_main=m2;
 const first=await updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(first.status).toBe('verified');stage=2;
 report.pr.head=h2;report.pr_update_action_id=first.proof.action_id;report.expected_main=m3;
 const second=await updateManagedPrBranch({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(second.status).toBe('verified');
 report.pr.head=h3;report.pr_update_action_id=second.proof.action_id;delete report.expected_main;
 const result=await activateManagedWorkspaceResume({pool,input:{...f.input,report:JSON.stringify(report)}},options);expect(result.status).toBe('accepted');
 const {rows:[row]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[f.input.task_id,result.run_id]);
 expect(row.payload.manifest.pr_updates.map(x=>x.old_run_id)).toEqual([f.source,f.latest,f.latest]);
});
