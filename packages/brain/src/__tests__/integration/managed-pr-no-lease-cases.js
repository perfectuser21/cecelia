import express from 'express';
import request from 'supertest';
import {randomUUID} from 'node:crypto';
import {expect} from 'vitest';

export async function deliveryFixture(taskId,remote,merge) {
 const head=remote.head;
 const now=Date.now(),pr={url:remote.url,state:'MERGED',headRefOid:head,baseRefName:'main',headRefName:remote.branch,isCrossRepository:false,
  mergeCommit:{oid:merge},mergedAt:new Date(now-10000).toISOString()};
 const {checkCodingDelivery}=await import('../../lib/coding-delivery-readback.js');
 const verifyDelivery=(task,observed,_unused,base)=>checkCodingDelivery(task,observed,async args=>{
  if(args[0]==='pr')return [{name:'required',bucket:'pass'}];
  if(args[1].includes('/compare/'))return {status:'identical',ancestor:merge};return {base:remote.main};
 },base);
 const {verifyDirectorDelivery}=await import('../../lib/director-delivery.js');
 const verifyDirector=(task,observed)=>verifyDirectorDelivery(task,observed,{changes:async()=>false,observe:async()=>({version:'7'.repeat(40),invocation:'fixture',events:[{
  task_id:taskId,project_id:task.project_id,merge_sha:merge,director_sha:'7'.repeat(40),head_sha:head,pr_number:remote.number,
  receipt_id:randomUUID(),delivered_at:new Date().toISOString()}]})});
 return {pr,verifyDirector,verifyDelivery};
}

export async function checkNoLeaseDelivery({pool,f,run,remote,setLive}) {
 const taskId=f.input.task_id,repo=remote.repo,head=remote.head,merge='8'.repeat(40);
 const {rows:[before]}=await pool.query('SELECT result FROM tasks WHERE id=$1',[taskId]);
 const selection=before.result.coding_pathway_selection,hash='9'.repeat(64);
 const candidate={schema_version:1,stage:'candidate',task_id:taskId,actor:f.input.claimer,current_run_id:run,repo,
  branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:head,pr_state:'OPEN',merged:false,
  recorded_at:new Date().toISOString(),facts:['隔离验收'],evidence:[{path:'/fixture/self',command:'fixture',result:'PASS',sha256:hash}],dod_evidence:{}};
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');const app=express();app.use(express.json());registerTaskStatusRoutes(app);
 const {attachReviewedCandidate}=await import('./managed-pr-review-real-cases.js');
 await attachReviewedCandidate({pool,f,run,remote,candidate,criteria:selection.acceptance});
 const {pr,verifyDirector,verifyDelivery}=await deliveryFixture(taskId,remote,merge);
 const {reconcileVerifiedMerge}=await import('../../lib/verified-merge-reconciliation.js');
 const emitted=[];const options={readPr:async()=>({...pr,state:'OPEN'}),verifyDelivery,verifyDirector,terminalHook:async()=>{},emitRun:async(...args)=>emitted.push(args)};
 const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');
 const original=(await pool.query('SELECT *,claimed_at::text AS claim_epoch FROM tasks WHERE id=$1',[taskId])).rows[0];
 const artifacts=['fixture://kept',null,{path:'fixture-output'}];
 await pool.query("UPDATE task_runs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('artifacts',$3::jsonb) WHERE task_id=$1 AND run_id=$2",[taskId,run,JSON.stringify(artifacts)]);
 const originalRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 const {rows:[reservation]}=await pool.query("SELECT payload#>>'{manifest,old_run_id}' AS old_run FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[taskId,run]);
 const history=Array.from({length:10},()=>({attempt_id:randomUUID(),claimer:f.input.claimer,claim_epoch:f.input.claim_epoch,run_id:reservation.old_run,head_sha:head}));
 for(const attempt of history) {
  await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_recovery_attempt',$2,now()-interval '5 minutes')",[taskId,attempt]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_deferred',$2,now()-interval '4 minutes')",[taskId,{attempt_id:attempt.attempt_id,code:'VERIFIED_MERGE_GITHUB_PENDING'}]);
 }
 // 真实合并事务持有原单行锁时，已有历史延期的运行中状态读取不得等待它。
 const {hasAuthorizedRunBudget}=await import('../../lib/managed-delivery-run-budget.js');
 expect(await hasAuthorizedRunBudget(pool,taskId,run)).toBe(true);
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const readApp=express();registerTaskReadRoutes(readApp,pool);setLive(true);
 const {checkStatusMachineLock}=await import('./managed-status-machine-lock-cases.js');
 await checkStatusMachineLock({pool,f,run,remote,setLive});
 for(const [receipt,state,worker] of [[null,'working','running'],[{status:'exited',run_id:randomUUID()},'unconfirmed','unconfirmed']]) {
  await pool.query("UPDATE task_runs SET result=$3 WHERE task_id=$1 AND run_id=$2",[taskId,run,{...originalRun.result,...(receipt?{managed_coding_exit:receipt}:{})}]);
  const held=await pool.connect();let timer;
  try {
   await held.query('BEGIN');await held.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
   const response=await Promise.race([request(readApp).get('/'+taskId).then(r=>r),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('task read waited for merge lock')),5000);})]);
   expect(response.status).toBe(200);
   expect(response.body.managed_delivery).toMatchObject({state,worker_status:worker});
  } finally {clearTimeout(timer);await held.query('ROLLBACK');held.release();}
 }
 await pool.query('UPDATE task_runs SET result=$3 WHERE task_id=$1 AND run_id=$2',[taskId,run,originalRun.result]);setLive(true);
 const {withMachineResult}=await import('./managed-machine-result-cases.js');
 await withMachineResult(pool,original,pr,verifyDirector=>{
  setLive(false);
  return reconcileManagedCodingExit({pool,taskId},{emit:async()=>{},reconcileMerge:args=>reconcileVerifiedMerge({...args,...options,verifyDirector,readPr:async()=>pr})});
 });
 expect((await pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0]).toMatchObject({status:'completed',result:{handoff:{verdict:'PASS'},director_delivery:{task_id:taskId}}});
 const endedFresh=(await pool.query('SELECT status,ended_at,result FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 expect(endedFresh.status).toBe('failed');expect(endedFresh.ended_at).toBeTruthy();expect(endedFresh.result.managed_coding_exit.exit_code).toBe(1);expect(endedFresh.result.artifacts).toEqual(artifacts);
 expect(emitted).toHaveLength(1);expect(emitted[0][0]).toBe('run.finished');emitted.length=0;

 // Reset this isolated fixture to exercise the independent pending-then-retry ordering.
 await pool.query(`UPDATE tasks SET status=$2,result=$3,completed_at=$4,pr_url=$5,pr_status=$6,pr_merged_at=$7,
  claimed_by=$8,claimed_at=$9,payload=$10 WHERE id=$1`,
  [taskId,original.status,original.result,original.completed_at,original.pr_url,original.pr_status,original.pr_merged_at,
   original.claimed_by,original.claim_epoch,original.payload]);
 await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5 WHERE task_id=$1 AND run_id=$2',
  [taskId,run,originalRun.status,originalRun.ended_at,originalRun.result]);
 await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_coding_exit_reconciled','managed_delivery_recovery_attempt','verified_merge_reconciled') AND (payload->>'run_id'=$2 OR payload->>'source_error'='managed_coding_exit')",[taskId,run]);
 const exit=await reconcileManagedCodingExit({pool,taskId},{emit:async()=>{},reconcileMerge:args=>reconcileVerifiedMerge({...args,...options})});
 expect(exit).toMatchObject({status:'released',delivery:{status:'deferred',reason:'VERIFIED_MERGE_GITHUB_PENDING'}});
 const router=express.Router();registerTaskReadRoutes(router,pool);app.use('/read',router);
 const pending=await request(app).get(`/read/${taskId}`);expect(pending.body.managed_delivery).toMatchObject({state:'exited_pending_delivery',lease_status:'absent'});
 expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_rejected'",[taskId])).rows[0].n).toBe(0);
 await pool.query("UPDATE task_events SET created_at=now()-interval '4 minutes' WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt'",[taskId]);
 await pool.query("UPDATE task_events SET created_at=now()-interval '3 minutes' WHERE task_id=$1 AND event_type='managed_delivery_deferred'",[taskId]);
 const managedRecovery={claimer:f.input.claimer,claim_epoch:f.input.claim_epoch,run_id:run,head_sha:head};
 await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()-interval '1 second')",[taskId,f.input.claimer,f.input.claim_epoch]);
 await expect(reconcileVerifiedMerge({pool,taskId,managedDelivery:true,managedRecovery,...options,readPr:async()=>pr})).rejects.toThrow();
 await pool.query('DELETE FROM task_leases WHERE task_id=$1',[taskId]);
 const {recordProjectionCommand}=await import('../../projection/commands.js');
 await recordProjectionCommand(pool,{target:'notion',externalId:`delivery-stop-${run}`,entityId:taskId,commandType:'cancel_requested'});
 await expect(reconcileVerifiedMerge({pool,taskId,managedDelivery:true,managedRecovery,...options,readPr:async()=>pr})).rejects.toThrow();
 await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[taskId]);
 const {createManagedCodingExitReaper}=await import('../../lib/managed-coding-exit-reaper.js');
 const reaper=createManagedCodingExitReaper({recover:args=>reconcileVerifiedMerge({...args,...options,readPr:async()=>pr}),emit:async()=>{}});
 // 旧运行延期只有唯一预约和唯一结果时才能排除。
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claim_epoch}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt' AND payload->>'attempt_id'=ANY($2::text[])",[taskId,history.map(x=>x.attempt_id)]);
 const wrongEpoch=await request(app).get(`/read/${taskId}`);expect(wrongEpoch.body.managed_delivery).toMatchObject({state:'needs_attention',retry_exhausted:true});
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claim_epoch}',to_jsonb('invalid'::text)) WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt' AND payload->>'attempt_id'=ANY($2::text[])",[taskId,history.map(x=>x.attempt_id)]);
 const invalidEpoch=await request(app).get(`/read/${taskId}`);expect(invalidEpoch.status).toBe(200);expect(invalidEpoch.body.managed_delivery.retry_exhausted).toBe(true);
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claim_epoch}',to_jsonb($3::text)) WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt' AND payload->>'attempt_id'=ANY($2::text[])",[taskId,history.map(x=>x.attempt_id),f.input.claim_epoch]);
 const oldTiming=(await pool.query('SELECT ended_at FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,reservation.old_run])).rows[0].ended_at;
 await pool.query("UPDATE task_runs SET ended_at=(SELECT started_at+interval '1 second' FROM task_runs WHERE task_id=$1 AND run_id=$3) WHERE task_id=$1 AND run_id=$2",[taskId,reservation.old_run,run]);
 const wrongTime=await request(app).get(`/read/${taskId}`);expect(wrongTime.body.managed_delivery).toMatchObject({state:'needs_attention',retry_exhausted:true});
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('UPDATE task_runs SET ended_at=$3 WHERE task_id=$1 AND run_id=$2',[taskId,reservation.old_run,oldTiming]);
 const dupIds=[];for(const attempt of history)dupIds.push((await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_recovery_attempt',$2,now()-interval '5 minutes') RETURNING id",[taskId,attempt])).rows[0].id);
 const ambiguous=await request(app).get(`/read/${taskId}`);expect(ambiguous.body.managed_delivery).toMatchObject({state:'needs_attention',retry_exhausted:true});
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('DELETE FROM task_events WHERE id=ANY($1::uuid[])',[dupIds]);
 const unknownIds=(await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) SELECT $1,'managed_delivery_deferred',$2,now()-interval '3 minutes' FROM generate_series(1,9) RETURNING id",[taskId,{code:'UNKNOWN'}])).rows.map(x=>x.id);
 const unknown=await request(app).get(`/read/${taskId}`);expect(unknown.body.managed_delivery).toMatchObject({state:'needs_attention',retry_exhausted:true});
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('DELETE FROM task_events WHERE id=ANY($1::uuid[])',[unknownIds]);
 const currentAttempts=Array.from({length:9},()=>({...history[0],attempt_id:randomUUID(),run_id:run})),currentIds=[];
 for(const attempt of currentAttempts) {
  currentIds.push((await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_recovery_attempt',$2,now()-interval '5 minutes') RETURNING id",[taskId,attempt])).rows[0].id);
  currentIds.push((await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_deferred',$2,now()-interval '3 minutes') RETURNING id",[taskId,{attempt_id:attempt.attempt_id,code:'DIRECTOR_RESULT_READ_REQUIRED'}])).rows[0].id);
 }
 const exhausted=await request(app).get(`/read/${taskId}`);expect(exhausted.body.managed_delivery).toMatchObject({state:'needs_attention',retry_exhausted:true,deferred_count:10});
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('DELETE FROM task_events WHERE id=ANY($1::uuid[])',[currentIds]);
 const inflight=(await pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_recovery_attempt',$2,now()-interval '5 minutes') RETURNING id",[taskId,{...history[0],attempt_id:randomUUID()}])).rows[0].id;
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('DELETE FROM task_events WHERE id=$1',[inflight]);
 const baseline=(await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[taskId,run])).rows[0];
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{selection_sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[baseline.id]);
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[baseline.id,baseline.payload]);
 const rejected=(await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_delivery_rejected',$2) RETURNING id",[taskId,{code:'VERIFIED_MERGE_GITHUB_MISMATCH'}])).rows[0].id;
 await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query('DELETE FROM task_events WHERE id=$1',[rejected]);
 // 未提交的真实取消先持共享锁，提交前对其他事务不可见。
 const stopClient=await pool.connect();
 try {
  await stopClient.query('BEGIN');
  await recordProjectionCommand(stopClient,{target:'notion',externalId:`delivery-race-${run}`,entityId:taskId,commandType:'cancel_requested'});
  await reaper(pool);expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
  expect((await pool.query('SELECT status FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0].status).toBe('running');
  await stopClient.query('COMMIT');
 } finally {await stopClient.query('ROLLBACK').catch(()=>{});stopClient.release();}
 await expect(reconcileVerifiedMerge({pool,taskId,managedDelivery:true,managedRecovery,...options,readPr:async()=>pr})).rejects.toThrow();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[taskId]);
 await pool.query("UPDATE task_events SET created_at=now()-interval '3 minutes' WHERE task_id=$1 AND event_type='managed_delivery_deferred'",[taskId]);
 await pool.query("UPDATE task_events SET created_at=now()-interval '4 minutes' WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt'",[taskId]);
 await pool.query(`CREATE FUNCTION fail_completion_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='completed' THEN RAISE EXCEPTION 'fixture rollback'; END IF; RETURN NEW; END $$;
  CREATE TRIGGER fail_completion_fixture BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION fail_completion_fixture()`);
 await reaper(pool);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status).toBe('in_progress');
 const rolledBack=(await pool.query('SELECT status,ended_at FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 expect(rolledBack).toMatchObject({status:'running',ended_at:null});expect(emitted).toHaveLength(0);
 await pool.query('DROP TRIGGER fail_completion_fixture ON tasks; DROP FUNCTION fail_completion_fixture()');
 await pool.query("UPDATE task_events SET created_at=now()-interval '3 minutes' WHERE task_id=$1 AND event_type='managed_delivery_deferred'",[taskId]);
 await pool.query("UPDATE task_events SET created_at=now()-interval '4 minutes' WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt'",[taskId]);
 await reaper(pool);
 const stored=(await pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(stored).toMatchObject({status:'completed',result:{ship_terminal:{merge_sha:merge},handoff:{verdict:'PASS'},director_delivery:{task_id:taskId}}});
 const ended=(await pool.query('SELECT status,ended_at,result FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 expect(ended.status).toBe('failed');expect(ended.ended_at).toBeTruthy();expect(ended.result.managed_coding_exit.run_id).toBe(run);expect(ended.result.artifacts).toEqual(artifacts);
 expect(emitted).toHaveLength(1);expect(emitted[0][0]).toBe('run.finished');
 expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_deferred' AND payload->>'attempt_id'=ANY($2::text[])",[taskId,history.map(x=>x.attempt_id)])).rows[0].n).toBe(10);

 setLive(true);
}
