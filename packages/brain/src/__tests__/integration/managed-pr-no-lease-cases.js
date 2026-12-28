import express from 'express';
import request from 'supertest';
import {randomUUID} from 'node:crypto';
import {expect} from 'vitest';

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
 const {reconcileVerifiedMerge}=await import('../../lib/verified-merge-reconciliation.js');
 const options={readPr:async()=>({...pr,state:'OPEN'}),verifyDelivery,verifyDirector,terminalHook:async()=>{}};
 const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');setLive(false);
 const original=(await pool.query('SELECT *,claimed_at::text AS claim_epoch FROM tasks WHERE id=$1',[taskId])).rows[0];
 const originalRun=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[taskId,run])).rows[0];
 const fresh=await reconcileManagedCodingExit({pool,taskId},{emit:async()=>{},reconcileMerge:args=>reconcileVerifiedMerge({...args,...options,readPr:async()=>pr})});
 expect(fresh).toMatchObject({status:'released',delivery:{status:'completed'}});
 expect((await pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0]).toMatchObject({status:'completed',result:{handoff:{verdict:'PASS'},director_delivery:{task_id:taskId}}});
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
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');const router=express.Router();registerTaskReadRoutes(router,pool);app.use('/read',router);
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
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const priorToken=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='isolated-test-internal-token';
 let result;try {
  const router=createCodingMergeGateRouter({pool,reconcileMerge:args=>reconcileVerifiedMerge({...args,...options,readPr:async()=>pr})});
  const delivery=express();delivery.use(express.json());delivery.use(router);
  result=await request(delivery).post('/reconcile').set('Authorization','Bearer isolated-test-internal-token').send({task_id:taskId,managed_recovery:managedRecovery});
 } finally {if(priorToken===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=priorToken;}
 expect(result.status,JSON.stringify(result.body)).toBe(200);expect(result.body.status).toBe('completed');
 const stored=(await pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(stored).toMatchObject({status:'completed',result:{ship_terminal:{merge_sha:merge},handoff:{verdict:'PASS'},director_delivery:{task_id:taskId}}});
 setLive(true);
}
