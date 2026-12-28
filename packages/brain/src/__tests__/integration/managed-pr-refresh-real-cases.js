import {expect} from 'vitest';
import express from 'express';
import request from 'supertest';

export async function checkCandidateRefresh({pool,f,run,remote,options,report,scope,setExited}) {
 const taskId=f.input.task_id,original=(await pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const oldRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 const eventIds=(await pool.query('SELECT id FROM task_events WHERE task_id=$1',[taskId])).rows.map(x=>x.id);
 const oldRemote=structuredClone(remote);let next,third;
 try {
  const {readChain}=await import('../../lib/managed-pr-candidate-refresh.js');
  expect((await readChain(pool,"SELECT current_setting('statement_timeout') AS timeout",[])).rows[0].timeout).toBe('85s');
  await expect(readChain(pool,'SELECT 1/0',[])).rejects.toBeTruthy();expect((await pool.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
  const candidate={schema_version:1,stage:'candidate',task_id:taskId,actor:f.input.claimer,current_run_id:run,
   repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,
   recorded_at:new Date().toISOString(),facts:['old fact'],evidence:[{path:'/fixture/base',sha256:'b'.repeat(64),command:'fixture',result:'PASS'}],dod_evidence:{}};
  const {attachReviewedCandidate}=await import('./managed-pr-review-real-cases.js');
  const reviewed=(await attachReviewedCandidate({pool,f,run,remote,candidate,criteria:original.result.coding_pathway_selection.acceptance,singleRecording:true})).candidate;
  setExited(run,true);
  const {inspectManagedCodingRun}=await import('../../execution-directory/coding-worker.js');
  const identity={task_id:taskId,run_id:run,repo:remote.repo,branch:remote.branch,machine_id:'us-mac-m4',account_id:'team1'};
  const signed=await inspectManagedCodingRun({pool,...identity});
  const exit={...signed,claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,run,{exit_code:exit.exit_code,managed_coding_exit:exit,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[taskId,exit]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[taskId]);
  const body={...structuredClone(report),old_run_id:run,scope,pr:{number:remote.number,head:remote.head},files:[]};
  Object.assign(body.workspace_inspection,{clean:true,head:remote.head});const firstMain='4'.repeat(40);body.expected_main=firstMain;
  const input={...f.input,run_id:run,report:JSON.stringify(body)};
  const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
  const firstHead='7'.repeat(40),secondHead='8'.repeat(40),secondMain='9'.repeat(40);let stage=0;
  const snapshots=[{...structuredClone(remote),main:firstMain},{...structuredClone(remote),head:firstHead,main:firstMain,merge_base:firstMain},
   {...structuredClone(remote),head:firstHead,main:secondMain,merge_base:firstMain},
   {...structuredClone(remote),head:secondHead,main:secondMain,merge_base:secondMain}];
  const inspect=async identity=>{const row=(await pool.query("SELECT result->'managed_coding_exit' AS exit FROM task_runs WHERE task_id=$1 AND run_id=$2",[identity.task_id,identity.run_id])).rows[0];return {...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:row.exit.exit_code,signal:row.exit.signal};};
  const updateOptions={...options,inspect,checkBlockedProject:async()=>true,readPrRemote:async()=>structuredClone(snapshots[stage]),
   submitUpdate:async()=>{stage++;},readCommit:async({head})=>({sha:head,parents:head===firstHead?[oldRemote.head,firstMain]:[firstHead,secondMain]}),isAncestor:async()=>true};
  const first=await updateManagedPrBranch({pool,input},updateOptions);expect(first.status).toBe('verified');stage=2;
  body.old_checkout_head=oldRemote.head;body.pr_update_action_id=first.proof.action_id;body.pr.head=firstHead;body.expected_main=secondMain;input.report=JSON.stringify(body);
  const second=await updateManagedPrBranch({pool,input},updateOptions);expect(second.status).toBe('verified');
  delete body.expected_main;body.pr.head=secondHead;body.pr_update_action_id=second.proof.action_id;input.report=JSON.stringify(body);
  Object.assign(remote,snapshots[3]);
  const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
  next=await activateManagedWorkspaceResume({pool,input},{...options,inspect});
  expect(next.status).toBe('accepted');
  const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');
  const app=express();app.use(express.json());registerTaskStatusRoutes(app);const reader=express.Router();registerTaskReadRoutes(reader,pool);app.use('/read',reader);
  const cap=()=>request(app).get(`/read/${taskId}/managed-pr-candidate-capability`).query({run_id:next.run_id});
  const updateEvent=(await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_verified' AND payload->>'action_id'=$2",[taskId,first.proof.action_id])).rows[0];
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{new_head}',to_jsonb(repeat('f',40))) WHERE id=$1",[updateEvent.id]);
  expect((await cap()).status).toBe(409);
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[updateEvent.id,updateEvent.payload]);
  const proof=await cap();expect(proof.status,JSON.stringify(proof.body)).toBe(200);
  expect(proof.body.candidate_refresh).toMatchObject({old_run_id:run,old_head_sha:oldRemote.head,head_sha:secondHead,main_sha:secondMain,update_action_ids:[first.proof.action_id,second.proof.action_id]});
  const patch=value=>request(app).patch(`/tasks/${taskId}`).send({result:{ship_candidate:value}});
  const fresh={...reviewed,current_run_id:next.run_id,head_sha:secondHead,recorded_at:new Date().toISOString(),facts:[],evidence:[{path:'/fixture/fresh-pr.json',sha256:'c'.repeat(64),command:'gh pr view --json number,url,state,headRefOid',result:'OBSERVED'}],dod_evidence:{}};
  expect((await patch({...fresh,dod_evidence:reviewed.dod_evidence})).status).toBe(409);
  expect((await patch({...fresh,evidence:reviewed.evidence})).status).toBeGreaterThanOrEqual(400);
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{stop_requested}','true') WHERE id=$1",[taskId]);
  expect((await patch(fresh)).status).toBe(409);await pool.query("UPDATE tasks SET payload=payload-'stop_requested' WHERE id=$1",[taskId]);
  await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()-interval '1 second')",[taskId,f.input.claimer,f.input.claim_epoch]);
  expect((await patch(fresh)).status).toBe(409);await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);
  const saved=await Promise.all([patch(fresh),patch(fresh)]);expect(saved.every(x=>x.status===200),JSON.stringify(saved.map(x=>x.body))).toBe(true);
  expect((await cap()).body.candidate.head_sha).toBe(secondHead);
  const done=await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:next.run_id});expect(done.status).toBe(204);
  const history=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed'",[taskId]);
  expect(history.rowCount).toBe(1);expect(history.rows[0].payload.old_candidate).toEqual(reviewed);
  await pool.query("UPDATE task_events SET event_type='hidden_refresh' WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed'",[taskId]);
  expect((await cap()).status).toBe(409);
  expect((await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:next.run_id})).status).toBe(409);
  await pool.query("UPDATE task_events SET event_type='managed_pr_candidate_refreshed' WHERE task_id=$1 AND event_type='hidden_refresh'",[taskId]);

  const {managedCandidateDigest}=await import('../../lib/managed-pr-candidate-write.js');
  const deep={...fresh,facts:['depth fixture']},deepDigest=managedCandidateDigest(deep),rootDigest=managedCandidateDigest(fresh);
  const chain=[rootDigest,...Array.from({length:199},(_,i)=>(i+1).toString(16).padStart(64,'0')),deepDigest];
  const advances=chain.slice(1).map((nextHash,i)=>({schema_version:'managed-pr-candidate-advanced/v1',task_id:taskId,run_id:next.run_id,
   claim_epoch:f.input.claim_epoch,old_candidate_sha256:chain[i],new_candidate_sha256:nextHash}));
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) SELECT $1,'managed_pr_candidate_advanced',value FROM jsonb_array_elements($2::jsonb)",[taskId,JSON.stringify(advances)]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_recorded',$2)",[taskId,{run_id:next.run_id,claim_epoch:f.input.claim_epoch,candidate_sha256:deepDigest,refreshed_from:run}]);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1",[taskId,deep]);
  expect((await cap()).status).toBe(200);expect((await patch({...deep,facts:['continued']})).status).toBe(200);expect((await cap()).status).toBe(200);
  const fork=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_advanced',$2) RETURNING id",[taskId,{...advances[100],new_candidate_sha256:'f'.repeat(64)}])).rows[0].id;
  expect((await cap()).status).toBe(409);await pool.query('DELETE FROM task_events WHERE id=$1',[fork]);
  const cycle=(await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_advanced' AND payload->>'new_candidate_sha256'=$2",[taskId,chain[100]])).rows[0];
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{old_candidate_sha256}',to_jsonb($2::text)) WHERE id=$1",[cycle.id,deepDigest]);
  expect((await cap()).status).toBe(409);await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[cycle.id,cycle.payload]);

  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_advanced'",[taskId]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'candidate_sha256'=$2",[taskId,deepDigest]);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1",[taskId,fresh]);
  const enriched={...fresh,facts:['new tests passed'],evidence:[...fresh.evidence,{path:'/fixture/new-tests.txt',sha256:'a'.repeat(64),command:'targeted tests',result:'PASS'}]};
  expect((await patch(enriched)).status).toBe(200);expect((await cap()).status).toBe(200);
  await pool.query("UPDATE task_events SET event_type='hidden_advance' WHERE task_id=$1 AND event_type='managed_pr_candidate_advanced'",[taskId]);
  expect((await cap()).status).toBe(409);
  await pool.query("UPDATE task_events SET event_type='managed_pr_candidate_advanced' WHERE task_id=$1 AND event_type='hidden_advance'",[taskId]);
  const renewed=await attachReviewedCandidate({pool,f,run:next.run_id,remote,candidate:enriched,criteria:original.result.coding_pathway_selection.acceptance,singleRecording:true});
  setExited(next.run_id,true);
  const secondExit={...(await inspectManagedCodingRun({pool,...identity,run_id:next.run_id})),claimed_by:f.input.claimer,claimed_at:f.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,next.run_id,{exit_code:secondExit.exit_code,managed_coding_exit:secondExit,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[taskId,secondExit]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[taskId]);
  const again={...structuredClone(report),old_run_id:next.run_id,scope,pr:{number:remote.number,head:remote.head},files:[]};
  Object.assign(again.workspace_inspection,{clean:true,head:remote.head});
  third=await activateManagedWorkspaceResume({pool,input:{...f.input,run_id:next.run_id,report:JSON.stringify(again)}},{...options,inspect});expect(third.status).toBe('accepted');
  const cap3=()=>request(app).get(`/read/${taskId}/managed-pr-candidate-capability`).query({run_id:third.run_id});
  expect((await cap3()).status).toBe(200);
  await pool.query("UPDATE task_events SET event_type='hidden_refresh' WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed'",[taskId]);
  expect((await cap3()).status).toBe(409);
  await pool.query("UPDATE task_events SET event_type='managed_pr_candidate_refreshed' WHERE task_id=$1 AND event_type='hidden_refresh'",[taskId]);
  const rebound=await patch({...renewed.candidate,current_run_id:third.run_id});expect(rebound.status,JSON.stringify(rebound.body)).toBe(200);
  expect((await request(app).get(`/read/${taskId}/managed-pr-review-completion`).query({run_id:third.run_id})).status).toBe(200);

 } finally {
  Object.assign(remote,oldRemote);setExited(run,false);if(next?.run_id)setExited(next.run_id,false);if(third?.run_id)setExited(third.run_id,false);
  await pool.query('UPDATE tasks SET status=$2,payload=$3,result=$4,blocked_reason=$5,blocked_at=$6,blocked_until=$7,error_message=$8 WHERE id=$1',[taskId,original.status,original.payload,original.result,original.blocked_reason,original.blocked_at,original.blocked_until,original.error_message]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5,error_message=$6 WHERE task_id=$1 AND run_id=$2',[taskId,run,oldRun.status,oldRun.ended_at,oldRun.result,oldRun.error_message]);
  await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id<>$2 AND run_id<>$3',[taskId,run,f.input.run_id]);
  await pool.query('DELETE FROM task_events WHERE task_id=$1 AND NOT (id=ANY($2::uuid[]))',[taskId,eventIds]);
 }
}
