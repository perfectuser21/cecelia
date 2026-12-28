import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readManagedWorkspaceResumeReservation } from './managed-workspace-resume-read.js';
import { readManagedPrResumeGithub } from './managed-pr-resume-github.js';
import { isManagedPrUpdateAncestor } from './managed-pr-update-github.js';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { createManagedPrBudget } from './managed-pr-budget.js';

const canonical=value=>Array.isArray(value)?value.map(canonical):value && typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const managedCandidateDigest=digest;

// Call only while holding the task's owner and row locks in the PATCH transaction.
export async function checkManagedPrCandidateWrite(db, task, candidate, {deadline=Date.now()+90000}={}) {
  if (task.executor_kind!=='external-worker' || task.payload?.base_repo!=='perfectuser21/cecelia') return;
  const budget=createManagedPrBudget(db,{deadline,alreadyInTransaction:true});
  const remaining=()=>{budget.signal.throwIfAborted();const ms=deadline-Date.now();if(ms<=0)throw Error('managed_pr_candidate_timeout');return ms;};
  db=budget.db;
  try {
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
  const remote=await readManagedPrResumeGithub({repo:reservation.repo,branch:reservation.branch,
    base:reservation.base_sha,scope:reservation.scope},budget.githubOptions);
  if (remote.number!==candidate.pr_number || remote.url!==candidate.pr_url || remote.head!==candidate.head_sha
    || !isDeepStrictEqual(reservation,await read())) throw Error('managed_pr_candidate_unconfirmed');
  const previous=task.result?.ship_candidate;
  if(previous?.head_sha && previous.head_sha!==candidate.head_sha) {
    if(previous.repo!==candidate.repo || previous.pr_number!==candidate.pr_number || previous.pr_url!==candidate.pr_url
      || !await isManagedPrUpdateAncestor({repo:candidate.repo,ancestor:previous.head_sha,head:candidate.head_sha},budget.githubOptions)
      || !await isManagedPrUpdateAncestor({repo:candidate.repo,ancestor:previous.head_sha,head:candidate.head_sha},budget.githubOptions)) throw Error('managed_pr_candidate_unconfirmed');
    const latest=await readManagedPrResumeGithub({repo:reservation.repo,branch:reservation.branch,
      base:reservation.base_sha,scope:reservation.scope},budget.githubOptions);
    if(!isDeepStrictEqual(remote,latest)||!isDeepStrictEqual(reservation,await read())) throw Error('managed_pr_candidate_unconfirmed');
  }
  const {consumeManagedPrReview,verifyPriorManagedReview}=await import('./managed-pr-review.js');
  if(previous?.current_run_id===reservation.new_run_id) {
    const priorRecord=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2 AND payload->>'candidate_sha256'=$3",[task.id,reservation.new_run_id,digest(previous)]);
    if(priorRecord.rowCount>1)throw Error('managed_pr_candidate_unconfirmed');
    if(priorRecord.rowCount===1)await (await import('./managed-pr-candidate-refresh.js')).verifyRefreshOrigin(db,task,previous,reservation,remote,priorRecord.rows[0].payload,{fetchFn:budget.fetchFn,signal:budget.signal});
    else if((await db.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed' AND payload->>'run_id'=$2",[task.id,reservation.new_run_id])).rowCount)throw Error('managed_pr_candidate_unconfirmed');
  }
  let rebind,refresh;
  if(previous?.current_run_id && previous.current_run_id!==reservation.new_run_id) {
    if(previous.head_sha!==candidate.head_sha) {
      const {verifyCandidateRefresh,sameRefreshedCandidate}=await import('./managed-pr-candidate-refresh.js');
      if(!sameRefreshedCandidate(previous,candidate,reservation.new_run_id,remote.head))throw Error('managed_pr_candidate_unconfirmed');
      refresh=await verifyCandidateRefresh(db,task,previous,reservation,remote,{fetchFn:budget.fetchFn,signal:budget.signal});
    } else {
      const {current_run_id:_oldRun,recorded_at:_oldTime,...oldRest}=previous;
      const {current_run_id:_newRun,recorded_at:newTime,...newRest}=candidate;
      if(!isDeepStrictEqual(oldRest,newRest)||typeof newTime!=='string'||!Number.isFinite(Date.parse(newTime)))throw Error('managed_pr_candidate_unconfirmed');
      rebind=await verifyPriorManagedReview(db,task,previous,reservation,remote,{requireNoOutgoing:true,fetchFn:budget.fetchFn,signal:budget.signal});
    }
  } else await consumeManagedPrReview(db,task,candidate,reservation,remote);
  remaining();
  const run=await db.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[task.id,reservation.new_run_id]);
  const launch=run.rows[0]?.launch;
  if(run.rowCount!==1||launch?.task_id!==task.id||launch.run_id!==reservation.new_run_id||launch.repo!==reservation.repo
    ||launch.branch!==reservation.branch||!launch.machine_id||!launch.account_id)throw Error('managed_pr_candidate_unconfirmed');
  const receipt=await inspectManagedCodingRun({pool:{query:(...args)=>db.query(...args),release(){}},
    task_id:task.id,run_id:reservation.new_run_id,machine_id:launch.machine_id,account_id:launch.account_id,repo:launch.repo,branch:launch.branch,fetchFn:budget.fetchFn});
  if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running'||!isDeepStrictEqual(reservation,await read()))throw Error('managed_pr_candidate_unconfirmed');
  remaining();
  if(refresh)await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_refreshed',$2::jsonb)",
    [task.id,{...refresh,task_id:task.id,run_id:reservation.new_run_id,claim_epoch:reservation.claim_epoch,
      old_candidate:previous,new_candidate_sha256:digest(candidate)}]);
  if(rebind)await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_rebound',$2::jsonb)",
    [task.id,{schema_version:'managed-pr-candidate-rebound/v1',task_id:task.id,run_id:reservation.new_run_id,claim_epoch:reservation.claim_epoch,
      ...rebind,old_candidate:previous,new_candidate_sha256:digest(candidate)}]);
  const refreshOrigins=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed' AND payload->>'run_id'=$2",[task.id,reservation.new_run_id]);
  if(refreshOrigins.rowCount>1)throw Error('managed_pr_candidate_unconfirmed');
  const refreshOrigin=refresh??refreshOrigins.rows[0]?.payload;
  if(refreshOrigin&&previous?.current_run_id===reservation.new_run_id&&digest(previous)!==digest(candidate)) {
    const outgoing=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_advanced' AND payload->>'run_id'=$2 AND payload->>'old_candidate_sha256'=$3",[task.id,reservation.new_run_id,digest(previous)]);
    if(outgoing.rowCount>1||(outgoing.rowCount===1&&outgoing.rows[0].payload?.new_candidate_sha256!==digest(candidate)))throw Error('managed_pr_candidate_unconfirmed');
    if(!outgoing.rowCount)await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_advanced',$2::jsonb)",[task.id,{schema_version:'managed-pr-candidate-advanced/v1',task_id:task.id,run_id:reservation.new_run_id,claim_epoch:reservation.claim_epoch,old_candidate_sha256:digest(previous),new_candidate_sha256:digest(candidate)}]);
  }
  const recorded=await db.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2 AND payload->>'claim_epoch'=$3 AND payload->>'candidate_sha256'=$4",[task.id,reservation.new_run_id,reservation.claim_epoch,digest(candidate)]);
  if(recorded.rowCount>1)throw Error('managed_pr_candidate_unconfirmed');
  if(!recorded.rowCount)await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_candidate_recorded',$2::jsonb)",
    [task.id,{run_id:reservation.new_run_id,claim_epoch:reservation.claim_epoch,candidate_sha256:digest(candidate),...(rebind?{rebound_from:rebind.old_run_id}:refreshOrigin?{refreshed_from:refreshOrigin.old_run_id}:{})}]);
  } finally {budget.close();await budget.settle();}
}

// A readback receipt proves the exact candidate passed the guarded transaction, not independent review.
export async function readManagedPrCandidateCapability(db,taskId,runId,options={}) {
  const read=()=>readManagedWorkspaceResumeReservation(db,taskId,runId,options);
  const m=await read();
  if(!m||!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(m.schema_version)) throw Error('unconfirmed');
  const response={schema_version:'managed-candidate-patch/v1',task_id:m.task_id,run_id:m.new_run_id,claimed_by:m.claimed_by,claim_epoch:m.claim_epoch};
  const {rows}=await db.query('SELECT result->\'ship_candidate\' AS candidate FROM tasks WHERE id=$1',[taskId]);
  const c=rows[0]?.candidate;
  if(!c)return {...response,candidate:null};
  if(c.current_run_id!==runId) {
    const taskRows=await db.query('SELECT * FROM tasks WHERE id=$1',[taskId]);if(taskRows.rowCount!==1)throw Error('unconfirmed');
    const remote=await readManagedPrResumeGithub({repo:m.repo,branch:m.branch,base:m.base_sha,scope:m.scope},options.githubOptions);
    const {verifyPriorManagedReview}=await import('./managed-pr-review.js');
    const refresh=c.head_sha!==remote.head;
    const proof=refresh?await (await import('./managed-pr-candidate-refresh.js')).verifyCandidateRefresh(db,taskRows.rows[0],c,m,remote,options)
      :await verifyPriorManagedReview(db,taskRows.rows[0],c,m,remote,{...options,requireNoOutgoing:true});
    const run=await db.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[taskId,runId]);
    const launch=run.rows[0]?.launch;
    const status=await (options.inspect??inspectManagedCodingRun)({pool:db,task_id:taskId,run_id:runId,repo:m.repo,branch:m.branch,machine_id:launch?.machine_id,account_id:launch?.account_id});
    const latest=await db.query("SELECT result->'ship_candidate' AS candidate FROM tasks WHERE id=$1",[taskId]);
    if(status?.schema_version!=='fleet-coding-inspect/v1'||status.status!=='running'||!isDeepStrictEqual(m,await read())||!isDeepStrictEqual(c,latest.rows[0]?.candidate))throw Error('unconfirmed');
    if(refresh)return {...response,candidate:null,candidate_refresh:{schema_version:proof.schema_version,old_run_id:proof.old_run_id,old_candidate_sha256:proof.old_candidate_sha256,old_head_sha:proof.old_head_sha,head_sha:proof.head_sha,main_sha:proof.main_sha,update_action_ids:proof.update_action_ids}};
    return {...response,candidate:null,candidate_rebind:{schema_version:'managed-candidate-rebind/v1',old_run_id:proof.old_run_id,old_candidate_sha256:proof.old_candidate_sha256,head_sha:proof.head_sha,main_sha:proof.main_sha}};
  }
  const event=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded'
    AND payload->>'run_id'=$2 AND payload->>'claim_epoch'=$3 AND payload->>'candidate_sha256'=$4`,[taskId,runId,m.claim_epoch,digest(c)]);
  if(!event.rowCount)return {...response,candidate:null};
  if(event.rowCount!==1)throw Error('unconfirmed');
  const remote=await readManagedPrResumeGithub({repo:m.repo,branch:m.branch,base:m.base_sha,scope:m.scope},{...options.githubOptions,includePrBase:true});
  if(c.task_id!==taskId||c.actor!==m.claimed_by||c.repo!==m.repo||c.pr_number!==m.pr.number
    ||c.pr_number!==remote.number||c.pr_url!==remote.url||c.head_sha!==remote.head)throw Error('unconfirmed');
  const taskRows=await db.query('SELECT * FROM tasks WHERE id=$1',[taskId]);if(taskRows.rowCount!==1)throw Error('unconfirmed');
  await (await import('./managed-pr-candidate-refresh.js')).verifyRefreshOrigin(db,taskRows.rows[0],c,m,remote,event.rows[0].payload,options);
  const again=await read(),current=await db.query("SELECT result->'ship_candidate' AS candidate FROM tasks WHERE id=$1",[taskId]);
  if(!isDeepStrictEqual(m,again)||!isDeepStrictEqual(c,current.rows[0]?.candidate))throw Error('unconfirmed');
  if(!/^[a-f0-9]{40}$/.test(remote.pr_base_sha??''))throw Error('unconfirmed');
  return {...response,candidate:{repo:c.repo,branch:m.branch,pr_number:c.pr_number,pr_url:c.pr_url,head_sha:c.head_sha,main_sha:remote.main,pr_base_sha:remote.pr_base_sha,merge_base_sha:remote.merge_base,candidate_sha256:digest(c)}};
}
