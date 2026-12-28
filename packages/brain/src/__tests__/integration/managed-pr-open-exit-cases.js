import express from 'express';
import request from 'supertest';
import {expect} from 'vitest';

export async function checkOpenPrExitRecovery({pool,f,run,remote,setLive}) {
 const taskId=f.input.task_id;
 const original=(await pool.query('SELECT *,claimed_at::text AS epoch FROM tasks WHERE id=$1',[taskId])).rows[0];
 const originalRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 const originalEvents=(await pool.query('SELECT id FROM task_events WHERE task_id=$1',[taskId])).rows.map(x=>x.id);
 const selection=original.result.coding_pathway_selection,hash='9'.repeat(64);
 const candidate={schema_version:1,stage:'candidate',task_id:taskId,actor:f.input.claimer,current_run_id:run,repo:remote.repo,
  branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,
  recorded_at:new Date().toISOString(),facts:['隔离事实'],evidence:[{path:'/fixture/check',command:'fixture',result:'PASS',sha256:hash}],dod_evidence:{}};
 const {attachReviewedCandidate}=await import('./managed-pr-review-real-cases.js');
 await attachReviewedCandidate({pool,f,run,remote,candidate,criteria:selection.acceptance});
 const candidateBefore=(await pool.query("SELECT result->'ship_candidate' AS c FROM tasks WHERE id=$1",[taskId])).rows[0].c;
 const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');
 const {reconcileVerifiedMerge}=await import('../../lib/verified-merge-reconciliation.js');
 const {recoverOpenPrCandidateExit}=await import('../../lib/managed-coding-open-pr-recovery.js');
 const observed={url:remote.url,state:'OPEN',headRefOid:remote.head,baseRefName:'main',headRefName:remote.branch,isCrossRepository:false,mergeCommit:null};
 let pr=observed,prReads=0;const readPr=async()=>{prReads++;return structuredClone(pr);};
 setLive(false);
 try {
  const released=await reconcileManagedCodingExit({pool,taskId},{emit:async()=>{},reconcileMerge:args=>reconcileVerifiedMerge({...args,readPr})});
  expect(released).toMatchObject({status:'released',delivery:{status:'deferred',reason:'VERIFIED_MERGE_GITHUB_PENDING'}});
  const recover=()=>recoverOpenPrCandidateExit({pool,taskId},{readPr,emit:async()=>{}});
  const priorReads=prReads;await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,pr_url}',to_jsonb('https://attacker.invalid/pr'::text)) WHERE id=$1",[taskId]);
  expect((await recover()).status).toBe('unconfirmed');expect(prReads).toBe(priorReads);await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,pr_url}',to_jsonb($2::text)) WHERE id=$1",[taskId,remote.url]);
  pr={...observed,headRefOid:'f'.repeat(40)};expect((await recover()).status).toBe('unconfirmed');pr=observed;
  pr={...observed,state:'CLOSED'};expect((await recover()).status).toBe('unconfirmed');pr=observed;
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb(repeat('e',40))) WHERE id=$1",[taskId]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)) WHERE id=$1",[taskId,remote.head]);
  await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",[taskId]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query('UPDATE tasks SET claimed_at=$2::timestamptz WHERE id=$1',[taskId,original.epoch]);
  const other=(await pool.query("INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,gen_random_uuid()::text,'running','{}') RETURNING run_id",[taskId])).rows[0].run_id;
  expect((await recover()).status).toBe('unconfirmed');await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,other]);
  await pool.query("UPDATE task_events SET event_type='hidden_open_pr_reservation' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[taskId,run]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query("UPDATE task_events SET event_type='managed_workspace_resume_reserved' WHERE task_id=$1 AND event_type='hidden_open_pr_reservation'",[taskId]);
  await pool.query("UPDATE task_events SET event_type='hidden_open_pr_candidate' WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2",[taskId,run]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query("UPDATE task_events SET event_type='managed_pr_candidate_recorded' WHERE task_id=$1 AND event_type='hidden_open_pr_candidate'",[taskId]);
  const pending=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_merge_reserved',$2) RETURNING id",[taskId,{run_id:run}])).rows[0].id;
  expect((await recover()).status).toBe('unconfirmed');await pool.query('DELETE FROM task_events WHERE id=$1',[pending]);
  const updatePending=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_update_reserved',$2) RETURNING id",[taskId,{repo:remote.repo,pr_number:remote.number,action_id:'pending-fixture'}])).rows[0].id;
  expect((await recover()).status).toBe('unconfirmed');await pool.query('DELETE FROM task_events WHERE id=$1',[updatePending]);
  expect((await recoverOpenPrCandidateExit({pool,taskId},{inspect:async()=>({schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1}),readPr,emit:async()=>{}})).status).toBe('unconfirmed');
  let reads=0;expect((await recoverOpenPrCandidateExit({pool,taskId},{readPr:async()=>++reads===1?observed:{...observed,headRefOid:'e'.repeat(40)},emit:async()=>{}})).status).toBe('unconfirmed');
  setLive(true);expect((await recover()).status).toBe('unconfirmed');setLive(false);
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{stop_requested}','true') WHERE id=$1",[taskId]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query("UPDATE tasks SET payload=payload-'stop_requested' WHERE id=$1",[taskId]);
  await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,'other',$2,'claim',now()+interval '1 hour')",[taskId,f.input.claim_epoch]);
  expect((await recover()).status).toBe('unconfirmed');await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);
  await pool.query("UPDATE task_events SET created_at=now()-interval '4 minutes' WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt'",[taskId]);
  await pool.query("UPDATE task_events SET created_at=now()-interval '3 minutes' WHERE task_id=$1 AND event_type='managed_delivery_deferred'",[taskId]);
  const pendingTask=(await pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
  const pendingRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
  const {createManagedCodingExitReaper}=await import('../../lib/managed-coding-exit-reaper.js');
  await createManagedCodingExitReaper({recover:args=>reconcileVerifiedMerge({...args,readPr}),openRecovery:args=>recoverOpenPrCandidateExit(args,{readPr,emit:async()=>{}}),emit:async()=>{}})(pool);
  const after=(await pool.query('SELECT *,claimed_at::text AS epoch FROM tasks WHERE id=$1',[taskId])).rows[0];
  const runRow=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
  expect(after).toMatchObject({status:'blocked',blocked_reason:'managed_coding_worker_exited',claimed_by:original.claimed_by,epoch:original.epoch});
  expect(after.result.ship_candidate).toEqual(candidateBefore);expect(runRow).toMatchObject({status:'failed',error_message:'managed_coding_worker_exited'});
  expect(runRow.result.managed_coding_exit.run_id).toBe(run);expect(runRow.result.exit_code).toBe(1);
  const event=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_open_pr_exit_blocked'",[taskId]);expect(event.rowCount).toBe(1);
  const {allPeersExited}=await import('../../lib/project-slot.js');
  expect(await allPeersExited(pool,[taskId],false)).toBe(true);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,facts}', '[\"changed\"]'::jsonb) WHERE id=$1",[taskId]);
  expect(await allPeersExited(pool,[taskId],false)).toBe(false);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1",[taskId,candidateBefore]);
  await pool.query("UPDATE task_events SET event_type='hidden_open_pr_exit' WHERE task_id=$1 AND event_type='managed_open_pr_exit_blocked'",[taskId]);
  expect(await allPeersExited(pool,[taskId],false)).toBe(false);
  await pool.query("UPDATE task_events SET event_type='managed_open_pr_exit_blocked' WHERE task_id=$1 AND event_type='hidden_open_pr_exit'",[taskId]);
  const conflict=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_merge_reserved',$2) RETURNING id",[taskId,{run_id:run}])).rows[0].id;
  expect(await allPeersExited(pool,[taskId],false)).toBe(false);
  await pool.query('DELETE FROM task_events WHERE id=$1',[conflict]);
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{stop_requested}','true') WHERE id=$1",[taskId]);
  expect(await allPeersExited(pool,[taskId],false)).toBe(false);
  await pool.query("UPDATE tasks SET payload=payload-'stop_requested' WHERE id=$1",[taskId]);
  // 恢复隔离夹具到已对账但仍待交付的现场，再构造耗尽的历史。
  await pool.query(`UPDATE tasks SET status=$2,blocked_reason=$3,blocked_at=$4,blocked_until=$5,error_message=$6 WHERE id=$1`,[taskId,pendingTask.status,pendingTask.blocked_reason,pendingTask.blocked_at,pendingTask.blocked_until,pendingTask.error_message]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5,error_message=$6 WHERE task_id=$1 AND run_id=$2',[taskId,run,pendingRun.status,pendingRun.ended_at,pendingRun.result,pendingRun.error_message]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_open_pr_exit_blocked'",[taskId]);
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
   SELECT task_id,event_type,payload,now()-interval '3 minutes' FROM task_events CROSS JOIN generate_series(1,9)
   WHERE task_id=$1 AND event_type='managed_delivery_deferred'`,[taskId]);
  const attempts=await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_deferred'",[taskId]);expect(attempts.rows[0].n).toBeGreaterThanOrEqual(10);
  let called=0;
  await createManagedCodingExitReaper({recover:async()=>{called++;},emit:async()=>{}})(pool);
  expect(called).toBe(0);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
  const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');const app=express();app.use(express.json());app.use(createCodingMergeGateRouter({pool,openPrRecoveryOptions:{readPr,emit:async()=>{}}}));
  const token=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='isolated-test-internal-token';
  try {
   const endpoint=`/managed-exit/${taskId}/open-pr-recover`,body={claimer:original.claimed_by,claim_epoch:original.epoch,run_id:run,head_sha:remote.head};
   const post=input=>request(app).post(endpoint).set('Authorization','Bearer isolated-test-internal-token').send(input);
   expect((await request(app).post(endpoint).send(body)).status).toBe(401);
   expect((await post({...body,claimer:'other'})).status).toBe(409);
   expect((await post({...body,head_sha:'e'.repeat(40)})).status).toBe(409);
   expect((await post({...body,run_id:'00000000-0000-4000-8000-000000000001'})).status).toBe(409);
   await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,'other',$2,'claim',now()+interval '1 hour')",[taskId,original.epoch]);
   expect((await post(body)).status).toBe(409);await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);
   await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{stop_requested}','true') WHERE id=$1",[taskId]);
   expect((await post(body)).status).toBe(409);await pool.query("UPDATE tasks SET payload=payload-'stop_requested' WHERE id=$1",[taskId]);
   const recovered=await post(body);expect(recovered.status,JSON.stringify(recovered.body)).toBe(200);
   expect(recovered.body.status).toBe('blocked');
   const replay=await post(body);expect(replay.status,JSON.stringify(replay.body)).toBe(200);expect(replay.body).toEqual(recovered.body);
   expect((await post({...body,claimer:'other'})).status).toBe(409);
   expect((await post({...body,head_sha:'e'.repeat(40)})).status).toBe(409);
   await pool.query("UPDATE tasks SET status='in_progress' WHERE id=$1",[taskId]);expect((await post(body)).status).toBe(409);
   await pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[taskId]);
   expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_open_pr_exit_blocked'",[taskId])).rows[0].n).toBe(1);
   expect((await request(app).get(`/managed-exit/${taskId}/open-pr-history`)).status).toBe(401);
   const history=await request(app).get(`/managed-exit/${taskId}/open-pr-history`).set('Authorization','Bearer isolated-test-internal-token');
   expect(history.status,JSON.stringify(history.body)).toBe(200);expect(history.body.events).toHaveLength(1);expect(history.body.events[0]).toMatchObject({task_id:taskId,run_id:run,head_sha:remote.head});
  } finally {if(token===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=token;}
 } finally {
  await pool.query(`UPDATE tasks SET status=$2,claimed_by=$3,claimed_at=$4::timestamptz,payload=$5,result=$6,blocked_reason=$7,blocked_at=$8,blocked_until=$9,error_message=$10 WHERE id=$1`,[taskId,original.status,original.claimed_by,original.epoch,original.payload,original.result,original.blocked_reason,original.blocked_at,original.blocked_until,original.error_message]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5,error_message=$6 WHERE task_id=$1 AND run_id=$2',[taskId,run,originalRun.status,originalRun.ended_at,originalRun.result,originalRun.error_message]);
  await pool.query('DELETE FROM task_events WHERE task_id=$1 AND NOT (id=ANY($2::uuid[]))',[taskId,originalEvents]);
  await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);setLive(true);
 }
}
