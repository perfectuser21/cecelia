import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readManagedWorkspaceResumeReservation } from './managed-workspace-resume-read.js';
import { readManagedPrResumeGithub } from './managed-pr-resume-github.js';
import { isManagedPrUpdateAncestor } from './managed-pr-update-github.js';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';

const canonical=value=>Array.isArray(value)?value.map(canonical):value && typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const managedCandidateDigest=digest;

// Call only while holding the task's owner and row locks in the PATCH transaction.
export async function checkManagedPrCandidateWrite(db, task, candidate, {deadline=Date.now()+90000}={}) {
  const remaining=()=>{const ms=deadline-Date.now();if(ms<=0)throw Error('managed_pr_candidate_timeout');return ms;};
  const bounded=async promise=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('managed_pr_candidate_timeout')),remaining());})]);}finally{clearTimeout(timer);}};
  if (task.executor_kind!=='external-worker' || task.payload?.base_repo!=='perfectuser21/cecelia') return;
  const { rows } = await db.query(`SELECT payload FROM task_events WHERE task_id=$1
    AND event_type='managed_workspace_resume_reserved'
    AND payload#>>'{manifest,new_run_id}'=$2`, [task.id, task.payload?.current_run_id]);
  if (!rows.length) {
    const active=await db.query(`SELECT 1 FROM task_runs WHERE task_id=$1 AND status='running'
      AND ended_at IS NULL AND context ? 'workspace_resume_reserved'`,[task.id]);
    if (active.rowCount) throw Error('managed_pr_candidate_unconfirmed');
    return;
  }
  if (rows.length !== 1) throw Error('managed_pr_candidate_unconfirmed');
  const schema=rows[0].payload?.manifest?.schema_version;
  if (schema==='managed-workspace-resume/v1') return;
  if (!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(schema)) throw Error('managed_pr_candidate_unconfirmed');
  const transaction=db;
  db={query:async(...args)=>{await transaction.query("SELECT set_config('statement_timeout',$1,true)",[String(remaining())]);return transaction.query(...args);}};
  await db.query('SELECT run_id FROM task_runs WHERE task_id=$1 FOR UPDATE',[task.id]);
  await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[task.id]);
  const read = () => readManagedWorkspaceResumeReservation(db, task.id, task.payload.current_run_id);
  const reservation=await read();
  if (!reservation || candidate?.schema_version!==1 || candidate.stage!=='candidate'
    || candidate.pr_state!=='OPEN' || candidate.merged!==false
    || candidate.task_id!==task.id || candidate.actor!==reservation.claimed_by
    || candidate.current_run_id!==reservation.new_run_id || candidate.repo!==reservation.repo
    || (candidate.branch!=null && candidate.branch!==reservation.branch)
    || candidate.pr_number!==reservation.pr.number || candidate.pr_url!==reservation.pr.url
    || !/^[a-f0-9]{40}$/.test(candidate.head_sha??'')) throw Error('managed_pr_candidate_unconfirmed');
  const remote=await bounded(readManagedPrResumeGithub({repo:reservation.repo,branch:reservation.branch,
    base:reservation.base_sha,scope:reservation.scope}));
  if (remote.number!==candidate.pr_number || remote.url!==candidate.pr_url || remote.head!==candidate.head_sha
    || !isDeepStrictEqual(reservation,await read())) throw Error('managed_pr_candidate_unconfirmed');
  const previous=task.result?.ship_candidate;
  if(previous?.head_sha && previous.head_sha!==candidate.head_sha) {
    if(previous.repo!==candidate.repo || previous.pr_number!==candidate.pr_number || previous.pr_url!==candidate.pr_url
      || !await bounded(isManagedPrUpdateAncestor({repo:candidate.repo,ancestor:previous.head_sha,head:candidate.head_sha}))
      || !await bounded(isManagedPrUpdateAncestor({repo:candidate.repo,ancestor:previous.head_sha,head:candidate.head_sha}))) throw Error('managed_pr_candidate_unconfirmed');
    const latest=await bounded(readManagedPrResumeGithub({repo:reservation.repo,branch:reservation.branch,
      base:reservation.base_sha,scope:reservation.scope}));
    if(!isDeepStrictEqual(remote,latest)||!isDeepStrictEqual(reservation,await read())) throw Error('managed_pr_candidate_unconfirmed');
  }
  const {consumeManagedPrReview}=await import('./managed-pr-review.js');
  await consumeManagedPrReview(db,task,candidate,reservation,remote);
  remaining();
  const run=await db.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[task.id,reservation.new_run_id]);
  const launch=run.rows[0]?.launch;
  if(run.rowCount!==1||launch?.task_id!==task.id||launch.run_id!==reservation.new_run_id||launch.repo!==reservation.repo
    ||launch.branch!==reservation.branch||!launch.machine_id||!launch.account_id)throw Error('managed_pr_candidate_unconfirmed');
  const receipt=await inspectManagedCodingRun({pool:{query:(...args)=>db.query(...args),release(){}},
    task_id:task.id,run_id:reservation.new_run_id,machine_id:launch.machine_id,account_id:launch.account_id,repo:launch.repo,branch:launch.branch});
  if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running'||!isDeepStrictEqual(reservation,await read()))throw Error('managed_pr_candidate_unconfirmed');
  remaining();
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_recorded',$2::jsonb)",
    [task.id,{run_id:reservation.new_run_id,claim_epoch:reservation.claim_epoch,candidate_sha256:digest(candidate)}]);
}

// A readback receipt proves the exact candidate passed the guarded transaction, not independent review.
export async function readManagedPrCandidateCapability(db,taskId,runId,options={}) {
  const read=()=>readManagedWorkspaceResumeReservation(db,taskId,runId,options);
  const m=await read();
  if(!m||!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(m.schema_version)) throw Error('unconfirmed');
  const response={schema_version:'managed-candidate-patch/v1',task_id:m.task_id,run_id:m.new_run_id,claimed_by:m.claimed_by,claim_epoch:m.claim_epoch};
  const {rows}=await db.query('SELECT result->\'ship_candidate\' AS candidate FROM tasks WHERE id=$1',[taskId]);
  const c=rows[0]?.candidate;
  if(!c||c.current_run_id!==runId)return {...response,candidate:null};
  const event=await db.query(`SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded'
    AND payload->>'run_id'=$2 AND payload->>'claim_epoch'=$3 AND payload->>'candidate_sha256'=$4 LIMIT 1`,[taskId,runId,m.claim_epoch,digest(c)]);
  if(!event.rowCount)return {...response,candidate:null};
  const remote=await readManagedPrResumeGithub({repo:m.repo,branch:m.branch,base:m.base_sha,scope:m.scope},{...options.githubOptions,includePrBase:true});
  if(c.task_id!==taskId||c.actor!==m.claimed_by||c.repo!==m.repo||c.pr_number!==m.pr.number
    ||c.pr_number!==remote.number||c.pr_url!==remote.url||c.head_sha!==remote.head)throw Error('unconfirmed');
  const again=await read(),current=await db.query("SELECT result->'ship_candidate' AS candidate FROM tasks WHERE id=$1",[taskId]);
  if(!isDeepStrictEqual(m,again)||!isDeepStrictEqual(c,current.rows[0]?.candidate))throw Error('unconfirmed');
  if(!/^[a-f0-9]{40}$/.test(remote.pr_base_sha??''))throw Error('unconfirmed');
  return {...response,candidate:{repo:c.repo,branch:m.branch,pr_number:c.pr_number,pr_url:c.pr_url,head_sha:c.head_sha,main_sha:remote.main,pr_base_sha:remote.pr_base_sha,merge_base_sha:remote.merge_base,candidate_sha256:digest(c)}};
}
