import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { createManagedCodingExitReaper } from '../../lib/managed-coding-exit-reaper.js';
import { recoverOpenPrCandidateExit } from '../../lib/managed-coding-open-pr-recovery.js';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';

export async function checkInitialExit(ctx, rejected, watch) {
 const pool=ctx.getPool(), f=await ctx.prFixture();
 const {input, snapshot:p, options}=f, {task_id:id,run_id:run,claimer:actor}=input;
 const raw={task_id:id,run_id:run,actor,repo:p.repo,branch:p.branch,pr_number:p.number,pr_url:p.url,
  head_sha:p.head,base_sha:p.base,pr_state:'OPEN'};
 const digest=createHash('sha256').update(JSON.stringify(raw)).digest('hex');
 const candidate={schema_version:1,stage:'candidate',task_id:id,current_run_id:run,actor,repo:p.repo,
  branch:p.branch,pr_number:p.number,pr_url:p.url,head_sha:p.head,pr_state:'OPEN',merged:false,
  recorded_at:new Date().toISOString(),facts:['Brain 核验开放 PR'],dod_evidence:{},
  evidence:[{path:'/fixture/original.json',sha256:digest,result:'OBSERVED',
    command:`GET /api/brain/tasks/${id}/managed-pr-observation?run_id=${run}`}]};
 await pool.query("UPDATE tasks SET status='in_progress',blocked_reason=NULL,result=result||$2::jsonb WHERE id=$1",
  [id,{ship_candidate:candidate,pr_url:p.url}]);
 await pool.query("UPDATE task_runs SET status='running',ended_at=NULL,error_message=NULL WHERE task_id=$1",[id]);
 if(watch)return watch(f,candidate);
 if(rejected) {
  const attempt_id=randomUUID();
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES
   ($1,'managed_delivery_recovery_attempt',$2,now()-interval '4 minutes'),
   ($1,'managed_delivery_rejected',$3,now()-interval '3 minutes')`,[id,
   {attempt_id,run_id:run,head_sha:p.head,claimer:actor,claim_epoch:input.claim_epoch,retry:false,deferred_count:0},
   {attempt_id,code:'VERIFIED_MERGE_EVIDENCE_INVALID'}]);
 }
 const remote={url:p.url,state:'OPEN',headRefOid:p.head,baseRefName:'main',headRefName:p.branch,isCrossRepository:false};
 const openRecovery=args=>recoverOpenPrCandidateExit(args,{inspect:options.inspect,readPr:async()=>remote,
  readRemote:options.readPrRemote,emit:async()=>{}});
 const read=async()=> (await pool.query('SELECT status,result FROM tasks WHERE id=$1',[id])).rows[0];
 const exit=()=>openRecovery({pool,taskId:id});
 await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,evidence,0,sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[id]);
 expect((await exit()).status).toBe('unconfirmed');
 await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2) WHERE id=$1",[id,candidate]);
 const original=p.files; p.files=[{path:'outside.js',status:'modified'}];
 expect((await exit()).status).toBe('unconfirmed');p.files=original;
 await pool.query("UPDATE tasks SET payload=payload||'{\"owner_hold\":true}'::jsonb WHERE id=$1",[id]);
 expect((await exit()).status).toBe('unconfirmed');
 await pool.query("UPDATE tasks SET payload=payload-'owner_hold' WHERE id=$1",[id]);
 const reaper=createManagedCodingExitReaper({openRecovery,recover:async()=>{throw Error('unexpected merge')}});
 if(rejected)await reaper(pool);
 else {
  const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');
  await pool.query("UPDATE task_runs SET result=NULL WHERE task_id=$1",[id]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled'",[id]);
  let mergeAttempts=0;
  await reconcileManagedCodingExit({pool,taskId:id},{inspect:options.inspect,openRecovery,
    reconcileMerge:async()=>{mergeAttempts++;},emit:async()=>{}});
  expect(mergeAttempts).toBe(0);
 }
 expect((await read()).status).toBe('blocked');
 expect((await read()).result.ship_candidate).toEqual(candidate);
 expect(f.calls()).toBe(0);
 const eventsBefore=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_initial_pr_archived'",[id]);
 expect(eventsBefore.rows.map(r=>r.payload.candidate)).toEqual([candidate]);
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{route_id}',to_jsonb('wrong'::text)) WHERE task_id=$1 AND event_type='managed_initial_pr_archived'",[id]);
 await expect(activateManagedWorkspaceResume({pool,input},options)).rejects.toThrow();
 expect(f.calls()).toBe(0);
 await pool.query("UPDATE task_events SET payload=$2 WHERE task_id=$1 AND event_type='managed_initial_pr_archived'",[id,eventsBefore.rows[0].payload]);
 const verdict=await activateManagedWorkspaceResume({pool,input},options);
 expect(f.calls()).toBe(1);
 expect((await read()).result.ship_candidate).toBeUndefined();
 const events=await pool.query("SELECT * FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_rejected'",[id]);
 expect(events.rowCount).toBe(rejected?1:0);
 expect(verdict).toBeTruthy();
 if(rejected) {
  const {relevantRejectionSql}=await import('../../lib/managed-delivery-run-budget.js');
  const active=async()=> (await pool.query(`SELECT count(*) AS n FROM task_events e JOIN tasks t ON t.id=e.task_id
    WHERE t.id=$1 AND ${relevantRejectionSql('e','t')}`,[id])).rows[0].n;
  expect(await active()).toBe('0');
  await pool.query("UPDATE task_events SET payload=payload-'initial_candidate_sha256' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[id]);
  expect(await active()).toBe('1');
 }
}

