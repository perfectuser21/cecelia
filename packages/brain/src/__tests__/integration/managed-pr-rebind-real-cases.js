import {expect} from 'vitest';
import express from 'express';
import request from 'supertest';

export async function checkRealCandidateRebind({pool,f,run,remote,options,report,scope,setExited,inspectControl,unreviewed=false}) {
 const taskId=f.input.task_id;
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const oldRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 const eventIds=(await pool.query('SELECT id FROM task_events WHERE task_id=$1',[taskId])).rows.map(r=>r.id);
 let next,third,fourth;
 try {
  const selection=task.result.coding_pathway_selection;
  const candidate={schema_version:1,stage:'candidate',task_id:taskId,actor:f.input.claimer,current_run_id:run,
   repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,
   recorded_at:new Date().toISOString(),facts:['fixture'],evidence:[{path:'/fixture/base',sha256:'b'.repeat(64),command:'fixture',result:'PASS'}],dod_evidence:{}};
  const {attachReviewedCandidate}=await import('./managed-pr-review-real-cases.js');
  let reviewed;
  if(unreviewed) {
   const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');const initial=express();initial.use(express.json());registerTaskStatusRoutes(initial);
   const saved=await request(initial).patch(`/tasks/${taskId}`).send({result:{ship_candidate:candidate}});expect(saved.status,JSON.stringify(saved.body)).toBe(200);reviewed=candidate;
  } else reviewed=(await attachReviewedCandidate({pool,f,run,remote,candidate,criteria:selection.acceptance,singleRecording:true})).candidate;
  setExited(run,true);
  const {inspectManagedCodingRun}=await import('../../execution-directory/coding-worker.js');
  const identity={task_id:taskId,run_id:run,repo:remote.repo,branch:remote.branch,machine_id:'us-mac-m4',account_id:'team1'};
  const signed=await inspectManagedCodingRun({pool,...identity});expect(signed.status).toBe('exited');
  const receipt={...signed,claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,run,{exit_code:receipt.exit_code,managed_coding_exit:receipt,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[taskId,receipt]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[taskId]);
  const r={...structuredClone(report),old_run_id:run,scope,pr:{number:remote.number,head:remote.head},files:[]};
  Object.assign(r.workspace_inspection,{clean:true,head:remote.head});
  const input={...f.input,run_id:run,report:JSON.stringify(r)};
  const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
  next=await activateManagedWorkspaceResume({pool,input},{...options,inspect:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
  expect(next.status).toBe('accepted');
  const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
  const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');
  const app=express();app.use(express.json());registerTaskStatusRoutes(app);const reader=express.Router();registerTaskReadRoutes(reader,pool);app.use('/read',reader);
  const cap=()=>request(app).get(`/read/${taskId}/managed-pr-candidate-capability`).query({run_id:next.run_id});
  const proof=await cap();expect(proof.status,JSON.stringify(proof.body)).toBe(200);expect(proof.body.candidate_rebind).toMatchObject({schema_version:'managed-candidate-rebind/v1',old_run_id:run,head_sha:remote.head,main_sha:remote.main});
  const patch=value=>request(app).patch(`/tasks/${taskId}`).send({result:{ship_candidate:value}});
  expect((await patch({...reviewed,current_run_id:next.run_id,head_sha:'f'.repeat(40)})).status).toBe(409);
  const rebound={...reviewed,current_run_id:next.run_id};
  const responses=await Promise.all([patch(rebound),patch(rebound)]);expect(responses.every(x=>x.status===200),JSON.stringify(responses.map(x=>x.body))).toBe(true);
  const recordedOnce=await pool.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2",[taskId,next.run_id]);expect(recordedOnce.rowCount).toBe(1);
  expect((await cap()).body.candidate).toMatchObject({head_sha:remote.head,main_sha:remote.main});
  const done=await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:next.run_id});
  expect(done.status,JSON.stringify(done.body)).toBe(unreviewed?204:200);if(!unreviewed)expect(done.body).toMatchObject({run_id:next.run_id,report_sha256:reviewed.evidence.at(-1).sha256});
  setExited(next.run_id,true);
  const secondSigned=await inspectManagedCodingRun({pool,...identity,run_id:next.run_id});expect(secondSigned.status).toBe('exited');
  const secondExit={...secondSigned,claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,next.run_id,{exit_code:secondExit.exit_code,managed_coding_exit:secondExit,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[taskId,secondExit]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[taskId]);
  const r3={...r,old_run_id:next.run_id};
  third=await activateManagedWorkspaceResume({pool,input:{...f.input,run_id:next.run_id,report:JSON.stringify(r3)}},{...options,inspect:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
  expect(third.status).toBe('accepted');
  const cap3=()=>request(app).get(`/read/${taskId}/managed-pr-candidate-capability`).query({run_id:third.run_id});
  expect((await cap3()).status).toBe(200);
  const link=(await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_rebound' AND payload->>'run_id'=$2",[taskId,next.run_id])).rows[0];
  await pool.query('DELETE FROM task_events WHERE id=$1',[link.id]);expect((await cap3()).status).toBe(409);
  await pool.query("INSERT INTO task_events(id,task_id,event_type,payload) VALUES($1,$2,'managed_pr_candidate_rebound',$3)",[link.id,taskId,link.payload]);
  const originalMain=remote.main;remote.main='c'.repeat(40);expect((await cap3()).status).toBe(409);remote.main=originalMain;
  await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()-interval '1 second')",[taskId,f.input.claimer,f.input.claim_epoch]);
  expect((await cap3()).status).toBe(409);await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);
  const oldRecorded=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2",[taskId,next.run_id])).rows[0].payload;
  const duplicatedRecord=await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_recorded',$2) RETURNING id",[taskId,oldRecorded]);
  expect((await cap3()).status).toBe(409);await pool.query('DELETE FROM task_events WHERE id=$1',[duplicatedRecord.rows[0].id]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{old_candidate_sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[link.id]);
  expect((await cap3()).status).toBe(409);
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[link.id,link.payload]);
  const duplicate=await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_rebound',$2) RETURNING id",[taskId,link.payload]);
  expect((await cap3()).status).toBe(409);await pool.query('DELETE FROM task_events WHERE id=$1',[duplicate.rows[0].id]);
  const fork=await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_rebound',$2) RETURNING id",[taskId,{...link.payload,run_id:'00000000-0000-4000-8000-000000000001'}]);
  expect((await cap3()).status).toBe(409);await pool.query('DELETE FROM task_events WHERE id=$1',[fork.rows[0].id]);
  setExited(run,false);expect((await cap3()).status).toBe(409);setExited(run,true);
  const thirdCandidate={...rebound,current_run_id:third.run_id};
  if(!unreviewed) {
   const {checkManagedPrCandidateWrite}=await import('../../lib/managed-pr-candidate-write.js');
   const {recordProjectionCommand}=await import('../../projection/commands.js');
   const client=await pool.connect(),originalFetch=globalThis.fetch;let stopping,aborted=false,lateQueries=0;
   try {
    globalThis.fetch=(url,init)=>{init?.signal?.addEventListener('abort',()=>{aborted=true;},{once:true});return originalFetch(url,init);};
    await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0))",[taskId]);
    const taskLocked=(await client.query('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[taskId])).rows[0];
    let onStart;const started=new Promise(resolve=>{onStart=resolve;});inspectControl.delay=3000;inspectControl.count=0;inspectControl.onInspect=onStart;
    const tracked={query:(...args)=>{if(aborted)lateQueries++;return client.query(...args);}};
    const attempt=checkManagedPrCandidateWrite(tracked,taskLocked,thirdCandidate,{deadline:Date.now()+1500}).then(()=>null,error=>error);
    const reached=await Promise.race([started.then(()=>true),attempt.then(()=>false)]);expect(reached).toBe(true);
    let stopped=false;stopping=recordProjectionCommand(pool,{target:'notion',externalId:`rebind-budget-stop-${third.run_id}`,entityId:taskId,commandType:'cancel_requested'}).then(()=>{stopped=true;});
    const rejected=await attempt;expect(rejected).toBeTruthy();expect(aborted).toBe(true);expect(lateQueries).toBe(0);expect(stopped).toBe(false);expect(inspectControl.count).toBe(1);
    await client.query('ROLLBACK');await stopping;stopping=null;
    expect((await pool.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_rebound' AND payload->>'run_id'=$2",[taskId,third.run_id])).rowCount).toBe(0);
    await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[taskId]);
   } finally {globalThis.fetch=originalFetch;inspectControl.delay=0;inspectControl.onInspect=null;await client.query('ROLLBACK').catch(()=>{});client.release();if(stopping)await stopping;}
  }
  const thirdPatch=await patch(thirdCandidate);expect(thirdPatch.status,JSON.stringify(thirdPatch.body)).toBe(200);
  const thirdDone=await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:third.run_id});
  expect(thirdDone.status,JSON.stringify(thirdDone.body)).toBe(unreviewed?204:200);if(!unreviewed)expect(thirdDone.body).toMatchObject({run_id:third.run_id,report_sha256:reviewed.evidence.at(-1).sha256});
  if(unreviewed) {
   const freshReview=await attachReviewedCandidate({pool,f,run:third.run_id,remote,candidate:thirdCandidate,criteria:selection.acceptance,singleRecording:true});
   setExited(third.run_id,true);
   const signedThird=await inspectManagedCodingRun({pool,...identity,run_id:third.run_id});
   const thirdExit={...signedThird,claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
   await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,third.run_id,{exit_code:thirdExit.exit_code,managed_coding_exit:thirdExit,artifacts:[]}]);
   await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[taskId,thirdExit]);
   await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[taskId]);
   fourth=await activateManagedWorkspaceResume({pool,input:{...f.input,run_id:third.run_id,report:JSON.stringify({...r,old_run_id:third.run_id})}},{...options,inspect:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
   expect(fourth.status).toBe('accepted');
   const cap4=await request(app).get(`/read/${taskId}/managed-pr-candidate-capability`).query({run_id:fourth.run_id});expect(cap4.status,JSON.stringify(cap4.body)).toBe(200);
   const fourthPatch=await patch({...freshReview.candidate,current_run_id:fourth.run_id});expect(fourthPatch.status,JSON.stringify(fourthPatch.body)).toBe(200);
   const fourthDone=await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:fourth.run_id});
   expect(fourthDone.status,JSON.stringify(fourthDone.body)).toBe(200);expect(fourthDone.body.report_sha256).toBe(freshReview.review.report_sha256);
  }
 } finally {
  setExited(run,false);if(next?.run_id)setExited(next.run_id,false);if(third?.run_id)setExited(third.run_id,false);
  if(fourth?.run_id)await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,fourth.run_id]);
  if(third?.run_id)await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,third.run_id]);
  if(next?.run_id)await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,next.run_id]);
  await pool.query('DELETE FROM task_events WHERE task_id=$1 AND NOT (id=ANY($2::uuid[]))',[taskId,eventIds]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,error_message=$5,context=$6,result=$7 WHERE task_id=$1 AND run_id=$2',[taskId,run,oldRun.status,oldRun.ended_at,oldRun.error_message,oldRun.context,oldRun.result]);
  await pool.query('UPDATE tasks SET status=$2,blocked_reason=$3,payload=$4,result=$5 WHERE id=$1',[taskId,task.status,task.blocked_reason,task.payload,task.result]);
 }
}
