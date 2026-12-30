import {attachReviewedCandidate} from './managed-pr-review-real-cases.js';
import {reconcileVerifiedMerge} from '../../lib/verified-merge-reconciliation.js';
import {refreshedCandidate} from '../../lib/managed-pr-candidate-refresh.js';
import {createHash} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {expect} from 'vitest';
import {registerTaskStatusRoutes} from '../../routes/tasks-status.js';
import {reconcileManagedCodingExit} from '../../lib/managed-coding-exit-reconcile.js';
import {recoverOpenPrCandidateExit} from '../../lib/managed-coding-open-pr-recovery.js';
import {createManagedCodingExitReaper} from '../../lib/managed-coding-exit-reaper.js';
import {activateManagedWorkspaceResume} from '../../lib/managed-workspace-resume.js';
import {updateManagedPrBranch} from '../../lib/managed-pr-update.js';
import {relevantRejectionSql} from '../../lib/managed-delivery-run-budget.js';

export async function checkObservationRetries({pool,f,run,remote,options,report,exitedRuns},verifyMerge) {
 const id=f.input.task_id,app=express();
 app.use(express.json());registerTaskStatusRoutes(app);
 const read=async()=> (await pool.query('SELECT *,claimed_at::text AS claim_epoch FROM tasks WHERE id=$1',[id])).rows[0];
 const original=await read(),snapshot=structuredClone(remote);
 const originalRuns=(await pool.query('SELECT run_id FROM task_runs WHERE task_id=$1',[id])).rows.map(r=>r.run_id);
 const originalEvents=(await pool.query('SELECT id FROM task_events WHERE task_id=$1',[id])).rows.map(r=>r.id);
 const old=(await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[id,run])).rows[0];
 const exited=[];
 const {inspectManagedCodingRun}=await import('../../execution-directory/coding-worker.js');
 const inspect=identity=>exitedRuns.has(identity.run_id)?inspectManagedCodingRun(identity):options.inspect(identity);

 try {
  let current=run;
  const stages=[['3','4'],['7','8']];
  stages.push([null,null,'review'],['a','b','rebind'],['d','e','renew'],verifyMerge?['5','6','refresh']:[null,null,'refresh']);
  let previous,archives=0;
  for(const [main,head,stage] of stages) {
   const deferred=['review','rebind','renew'].includes(stage);
   const observed={baseRefOid:remote.main,headRefName:remote.branch,headRefOid:remote.head,
    isCrossRepository:false,number:remote.number,state:'OPEN',url:remote.url};
   const sha256=createHash('sha256').update(JSON.stringify(observed)+'\n').digest('hex');
   let candidate={schema_version:1,stage:'candidate',task_id:id,current_run_id:current,actor:f.input.claimer,
    repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,
    recorded_at:new Date().toISOString(),facts:['宿主只读核验'],dod_evidence:{},evidence:[{
     path:'/fixture/'+id+'/'+current+'/.candidate-observation.12345678/pr.json',sha256,result:'OBSERVED',
     command:`gh pr view ${remote.number} --repo ${remote.repo} --json number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid`}]};
   if(stage==='rebind')candidate={...previous,current_run_id:current,recorded_at:new Date().toISOString()};
   if(stage==='renew'||stage==='refresh') {
    const raw={headRefOid:remote.head,number:remote.number,state:'OPEN',url:remote.url};
    candidate=refreshedCandidate(previous,current,remote.head,new Date().toISOString(),[{
     command:'gh pr view --json number,url,state,headRefOid',result:'OBSERVED',
     path:'/fixture/'+id+'/'+current+'/.scope-tmp/managed-pr-refresh-09EQgt/pr.json',
     sha256:createHash('sha256').update(JSON.stringify(raw)+'\n').digest('hex')}]);
   }
   if(stage==='review'||stage==='renew'){
    ({candidate}=await attachReviewedCandidate({pool,f,run:current,remote,candidate,criteria:original.result.coding_pathway_selection.acceptance,singleRecording:true}));
   }else{
    const saved=await request(app).patch('/tasks/'+id).send({result:{ship_candidate:candidate}});
    expect(saved.status,stage+JSON.stringify(saved.body)).toBe(200);
   }
   previous=candidate;
   exitedRuns.add(current);exited.push(current);
   const readPr=async()=>({...observed,baseRefOid:remote.main,baseRefName:'main',mergeCommit:null});
   const released=await reconcileManagedCodingExit({pool,taskId:id},{emit:async()=>{},reconcileMerge:args=>reconcileVerifiedMerge({...args,readPr})});
   expect(released,stage).toMatchObject({status:'released',delivery:{reason:deferred?'VERIFIED_MERGE_GITHUB_PENDING':'VERIFIED_MERGE_EVIDENCE_INVALID'}});
   const recover=()=>recoverOpenPrCandidateExit({pool,taskId:id},{readPr,readRemote:async()=>structuredClone(remote),emit:async()=>{}});
   if(deferred) {
    expect((await recover()).status,stage).toBe('blocked');
    if(main)remote.main=main.repeat(40);
   } else {
   archives++;
   if(main)remote.main=main.repeat(40);
   await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,evidence,0,sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[id]);
   expect((await recover()).status).toBe('unconfirmed');
   await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2) WHERE id=$1",[id,candidate]);
   const files=remote.files;remote.files=[{path:'outside.js',status:'modified'}];
   expect((await recover()).status).toBe('unconfirmed');remote.files=files;
   const rejection=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_rejected' ORDER BY created_at DESC LIMIT 1",[id]);
   const row=rejection.rows[0];
   await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[row.id,{...row.payload,code:'VERIFIED_MERGE_GITHUB_MISMATCH'}]);
   expect((await recover()).status).toBe('unconfirmed');
   await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[row.id,row.payload]);
   if(stage==='refresh') {
    for(const [event,key] of [['managed_delivery_deferred','code'],['managed_pr_candidate_refreshed','prior'],
      ['managed_pr_candidate_rebound','old_candidate'],['managed_open_pr_exit_blocked','exit_code']]) {
     const {rows:[prior]}=await pool.query('SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type=$2 ORDER BY created_at ASC LIMIT 1 OFFSET $3',[id,event,event==='managed_open_pr_exit_blocked'?2:0]);
     await pool.query('UPDATE task_events SET payload=payload-($2::text) WHERE id=$1',[prior.id,key]);
     expect((await recover()).status,event).toBe('unconfirmed');
     await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[prior.id,prior.payload]);
    }
   }
   const reap=createManagedCodingExitReaper({openRecovery:recover});
   await reap(pool);
   expect((await read()).status,stage).toBe('blocked');
   expect((await recover()).status).toBe('unconfirmed');
   }
   const body={...structuredClone(report),old_run_id:current,pr:{number:remote.number,head:remote.head},expected_main:main?.repeat(40)};
   delete body.restore_failure_evidence;
   body.workspace_inspection.head=remote.head;
   const input={...f.input,run_id:current,report:JSON.stringify(body)};
   if(!main){
    const resumed=await activateManagedWorkspaceResume({pool,input},{...options,inspect});
    expect(resumed.status).toBe('accepted');current=resumed.run_id;
    if(!deferred) {
     expect((await read()).result.ship_candidate).toBeUndefined();
     expect(await activateManagedWorkspaceResume({pool,input},{...options,inspect})).toMatchObject({run_id:current,replay:true});
    }
    continue;
   }
   const oldHead=remote.head;
   expect(remote.main).toBe(body.expected_main);
   const update=()=>updateManagedPrBranch({pool,input},{...options,inspect,checkBlockedProject:async()=>true,
    submitUpdate:async()=>{remote.head=head.repeat(40);remote.merge_base=remote.main;},
    readCommit:async()=>({sha:remote.head,parents:[oldHead,remote.main]}),isAncestor:async()=>true});
   const archived=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_initial_pr_archived' ORDER BY created_at",[id]);
   expect(archived.rowCount).toBe(archives);
   if(!deferred){
   const first=archived.rows[0];
   await pool.query("UPDATE task_events SET payload=payload-'candidate_sha256' WHERE id=$1",[first.id]);
   await expect(update()).rejects.toThrow();
   await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[first.id,first.payload]);
   }
   const updated=await update();expect(updated.status).toBe('verified');
   delete body.expected_main;
   body.old_checkout_head=oldHead;body.pr.head=remote.head;body.pr_update_action_id=updated.proof.action_id;
   input.report=JSON.stringify(body);
   const resumed=await activateManagedWorkspaceResume({pool,input},{...options,inspect});
   expect(resumed.status).toBe('accepted');
   expect(await activateManagedWorkspaceResume({pool,input},{...options,inspect})).toMatchObject({run_id:resumed.run_id,replay:true});
   current=resumed.run_id;
   if(!deferred)expect((await read()).result.ship_candidate).toBeUndefined();
   const refused=await pool.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE ${relevantRejectionSql('e','t')})::int AS active
    FROM task_events e JOIN tasks t ON t.id=e.task_id WHERE t.id=$1 AND e.event_type='managed_delivery_rejected'`,[id]);
   expect(refused.rows[0]).toEqual({total:archives,active:0});
  }
  if(verifyMerge)await verifyMerge(current,async merge=>{
   const {deliveryFixture}=await import('./managed-pr-no-lease-cases.js');
   const {pr,verifyDelivery}=await deliveryFixture(id,remote,merge);
   const {withMachineResult}=await import('./managed-machine-result-cases.js');
   const {checkMachineReview}=await import('./managed-machine-review-cases.js');
   await withMachineResult(pool,await read(),pr,async verifyDirector=>{
    exitedRuns.add(current);exited.push(current);
    let pending;
    const exit=await reconcileManagedCodingExit({pool,taskId:id},{emit:async()=>{},reconcileMerge:args=>{pending=args;}});
    return {...exit,delivery:await checkMachineReview({
    ...pending,readPr:async()=>pr,verifyDelivery,verifyDirector,emitRun:async()=>{},terminalHook:async()=>{}})};
   },2);
   expect(await read()).toMatchObject({status:'completed',result:{ship_terminal:{merge_sha:merge},handoff:{verdict:'PASS'},director_delivery:{task_id:id}}});
   const history=await pool.query(`SELECT event_type,count(*)::int AS count FROM task_events WHERE task_id=$1
    AND event_type IN ('managed_delivery_deferred','managed_delivery_rejected','managed_initial_pr_archived') GROUP BY event_type`,[id]);
   expect(Object.fromEntries(history.rows.map(r=>[r.event_type,r.count]))).toEqual({
    managed_delivery_deferred:13,managed_delivery_rejected:3,managed_initial_pr_archived:3});
  });
 } finally {
  Object.assign(remote,snapshot);
  for(const runId of exited)exitedRuns.delete(runId);
  await pool.query('UPDATE tasks SET status=$2,payload=$3,result=$4,blocked_reason=$5,blocked_at=$6,blocked_until=$7,error_message=$8,completed_at=$9,pr_url=$10,pr_status=$11,pr_merged_at=$12,claimed_by=$13,claimed_at=$14 WHERE id=$1',[id,original.status,original.payload,original.result,original.blocked_reason,original.blocked_at,original.blocked_until,original.error_message,original.completed_at,original.pr_url,original.pr_status,original.pr_merged_at,original.claimed_by,original.claim_epoch]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5,error_message=$6 WHERE task_id=$1 AND run_id=$2',[id,run,old.status,old.ended_at,old.result,old.error_message]);
  await pool.query('DELETE FROM task_runs WHERE task_id=$1 AND NOT(run_id=ANY($2::text[]))',[id,originalRuns]);
  await pool.query('DELETE FROM task_events WHERE task_id=$1 AND NOT(id=ANY($2::uuid[]))',[id,originalEvents]);
 }
}
