import { createHash,randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateNoChangeInput } from './no-change-review.js';
import { currentRelease,loadWorkspaceResumeSource } from './managed-workspace-resume.js';
import { canDispatchBlockedWorkspaceF1 } from './managed-project-dispatch.js';
import { identityFields } from './managed-coding-exit-identity.js';
import { noRuntimeWriter } from './coding-slot-history.js';
import { runtimeOwners } from './slot-ownership-count.js';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { readManagedPrResumeGithub } from './managed-pr-resume-github.js';
import { validatePrSnapshot } from './managed-workspace-pr-evidence.js';
import { submitManagedPrUpdate,readManagedPrUpdateCommit,isManagedPrUpdateAncestor } from './managed-pr-update-github.js';
const fail=()=>{throw Object.assign(Error('MANAGED_PR_UPDATE_UNCONFIRMED'),{code:'MANAGED_PR_UPDATE_UNCONFIRMED'});};
const sha=x=>/^[a-f0-9]{40}$/.test(x??'');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export async function readManagedPrUpdateStatus(pool,{taskId,oldHead,actionId}) {
 if(typeof taskId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskId)
  ||Boolean(oldHead)===Boolean(actionId)||(oldHead&&(typeof oldHead!=='string'||!sha(oldHead)))
  ||(actionId&&(typeof actionId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(actionId))))fail();
 const {rows}=await pool.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved'
   AND (($2::text IS NOT NULL AND payload->>'old_head'=$2) OR ($3::text IS NOT NULL AND payload->>'action_id'=$3))`,[taskId,oldHead??null,actionId??null]);
 if(rows.length>1)fail();if(!rows.length)return {status:'not_found'};
 const reservation=rows[0].payload;
 const verified=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_verified' AND payload->>'action_id'=$2",[taskId,reservation.action_id]);
 if(verified.rowCount>1)fail();return verified.rowCount?{status:'verified',proof:verified.rows[0].payload}:{status:'pending',action_id:reservation.action_id};
}
export async function updateManagedPrBranch({pool,input},options={}) {
 const report=validateNoChangeInput(input),{expected_main,...prReport}=report;
 if(!sha(expected_main)||!prReport.pr)fail();
 const sourceInput={...input,report:JSON.stringify(prReport)},requestHash=hash(input),db=await pool.connect(),held=[];
 const releaseFn=options.readRelease??currentRelease,owners=options.readOwners??runtimeOwners,inspect=options.inspect??inspectManagedCodingRun;
 const remote=options.readPrRemote??readManagedPrResumeGithub,project=options.checkBlockedProject??canDispatchBlockedWorkspaceF1;
 const submit=options.submitUpdate??submitManagedPrUpdate,commit=options.readCommit??readManagedPrUpdateCommit,ancestor=options.isAncestor??isManagedPrUpdateAncestor;
 let projectLock=false,projectId,prLockKey;
 try {
  for(const id of [input.task_id,input.authority_id].sort()) {
   const {rows:[r]}=await db.query("SELECT pg_try_advisory_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[id]);
   if(!r?.acquired)fail();held.push(id);
  }
  const release=await releaseFn({mode:'pr'});
  await db.query('BEGIN');const initial=await loadWorkspaceResumeSource(db,sourceInput,release,true);await db.query('COMMIT');
  const task=initial.task,p=task.payload,remoteInput={repo:p.base_repo,branch:p.branch,base:p.base_sha,scope:p.director_coding_scope};
  if(!task.project_id)fail();projectId=task.project_id;
  const lock=await db.query("SELECT pg_try_advisory_lock(hashtextextended('project_dispatch:'||$1::uuid::text,0)) AS acquired",[task.project_id]);
  if(!lock.rows[0]?.acquired)fail();projectLock=true;
  prLockKey=`${p.base_repo}:${prReport.pr.number}`;
  const prLock=await db.query("SELECT pg_try_advisory_lock(hashtextextended('managed_pr_update:'||$1,0)) AS acquired",[prLockKey]);
  if(!prLock.rows[0]?.acquired){prLockKey=null;fail();}
  const before=await owners();if(!before?.ok)fail();
  for(const {identity,receipt} of initial.history) {const live=await inspect({pool,...identity});
   if(live?.schema_version!=='fleet-coding-inspect/v1'||live.status!=='exited'||!identityFields.every(k=>live[k]===identity[k])
     ||live.exit_code!==receipt.exit_code||(live.signal??null)!==receipt.signal)fail();}
  const after=await owners();if(!after?.ok||!noRuntimeWriter(before,after,input.task_id,input.run_id,Object.fromEntries(initial.history.map(x=>[x.identity.run_id,true]))))fail();
  await db.query('BEGIN');const fresh=await loadWorkspaceResumeSource(db,sourceInput,release,true);
  if(!isDeepStrictEqual(initial,fresh)||!await project(db,fresh.task,{runId:input.run_id,claimer:input.claimer,claimEpoch:input.claim_epoch},true))fail();
  const prior=await db.query("SELECT payload FROM task_events WHERE event_type='managed_pr_update_reserved' AND payload->>'repo'=$1 AND payload->>'pr_number'=$2 AND payload->>'old_head'=$3",[p.base_repo,String(prReport.pr.number),prReport.pr.head]);
  if(prior.rowCount>1||(prior.rowCount===1&&prior.rows[0].payload.request_sha256!==requestHash))fail();
  let reservation=prior.rows[0]?.payload;
  if(!reservation) {
   const first=await remote(remoteInput),second=await remote(remoteInput);
   validatePrSnapshot(first,task,prReport.pr);validatePrSnapshot(second,task,prReport.pr);
   if(!isDeepStrictEqual(first,second)||first.main!==expected_main)fail();
   if(first.merge_base===first.main){await db.query('COMMIT');return {status:'up_to_date'};}
   reservation={action_id:randomUUID(),request_sha256:requestHash,request_json:JSON.stringify(input),task_id:input.task_id,old_run_id:input.run_id,
    claimed_by:input.claimer,claim_epoch:input.claim_epoch,repo:p.base_repo,branch:p.branch,pr_number:first.number,old_head:first.head,observed_main:expected_main};
   await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_update_reserved',$2)",[input.task_id,reservation]);
   await db.query('COMMIT');
   try {await submit({repo:p.base_repo,number:first.number,head:first.head});} catch {}
  } else await db.query('COMMIT');
  const confirmed=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_verified' AND payload->>'action_id'=$2",[input.task_id,reservation.action_id]);
  if(confirmed.rowCount>1)fail();if(confirmed.rowCount===1)return {status:'verified',proof:confirmed.rows[0].payload};
  let first,second,a,b;
  try {
   first=await remote(remoteInput);second=await remote(remoteInput);
   if(!isDeepStrictEqual(first,second)||first.head===reservation.old_head)return {status:'pending',action_id:reservation.action_id};
   validatePrSnapshot(first,task,{number:reservation.pr_number,head:first.head});
   [a,b]=await Promise.all([commit({repo:p.base_repo,head:first.head}),commit({repo:p.base_repo,head:first.head})]);
   if(!isDeepStrictEqual(a,b)||a.sha!==first.head||a.parents?.length!==2||a.parents[0]!==reservation.old_head||!sha(a.parents[1])
     ||!await ancestor({repo:p.base_repo,ancestor:reservation.observed_main,head:a.parents[1]})
     ||!await ancestor({repo:p.base_repo,ancestor:a.parents[1],head:first.main}))fail();
  } catch {return {status:'pending',action_id:reservation.action_id};}
  await db.query('BEGIN');const final=await loadWorkspaceResumeSource(db,sourceInput,release,true);
  if(!isDeepStrictEqual(initial,final)||!await project(db,final.task,{runId:input.run_id,claimer:input.claimer,claimEpoch:input.claim_epoch},true))fail();
  const last=await remote(remoteInput);if(!isDeepStrictEqual(first,last))fail();
  const proof={schema_version:'managed-pr-update-verified/v1',action_id:reservation.action_id,task_id:input.task_id,old_run_id:input.run_id,
   claimed_by:input.claimer,claim_epoch:input.claim_epoch,repo:p.base_repo,branch:p.branch,pr_number:first.number,
   old_head:reservation.old_head,new_head:first.head,main:a.parents[1]};
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_update_verified',$2)",[input.task_id,proof]);
  await db.query('COMMIT');return {status:'verified',proof};
 } catch(error) {await db.query('ROLLBACK').catch(()=>{});throw error;}
 finally {if(prLockKey)await db.query("SELECT pg_advisory_unlock(hashtextextended('managed_pr_update:'||$1,0))",[prLockKey]).catch(()=>{});
  if(projectLock)await db.query("SELECT pg_advisory_unlock(hashtextextended('project_dispatch:'||$1::uuid::text,0))",[projectId]).catch(()=>{});
  for(const id of held.reverse())await db.query("SELECT pg_advisory_unlock(hashtextextended('headed_task_owner:'||$1::text,0))",[id]).catch(()=>{});db.release();}
}
