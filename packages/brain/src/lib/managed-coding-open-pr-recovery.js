import { registeredObservation, verifyRegisteredExit } from './managed-registered-observation.js';
import { initialObservation, verifyInitialExit } from './managed-initial-observation.js';
import { readManagedPrResumeGithub } from './managed-pr-resume-github.js';
import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';
import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { readManagedWorkspaceResumeReservation } from './managed-workspace-resume-read.js';
import { readManagedPrCandidateCapability, managedCandidateDigest } from './managed-pr-candidate-write.js';
import { readCompletionPr } from './task-completion-pr.js';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { finishRun } from './task-run.js';
import { transaction as defaultTransaction } from '../execution-directory/store.js';

const absent=()=>({status:'unconfirmed'});
const uuid=value=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value??'');
async function snapshot(db,taskId,lock=false) {
 const {rows}=await db.query(`SELECT t.id,t.project_id,t.task_type,t.status,t.executor_kind,t.claimed_by,t.claimed_at::text AS claimed_at,
   t.payload,t.result,t.pr_url,t.blocked_reason,t.blocked_at,t.blocked_until,
   r.context->'coding_launch' AS coding_launch,r.result->'managed_coding_exit' AS receipt,r.result AS run_result,
   ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')")} AS workspace_resume_inspect
   FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
   WHERE t.id=$1 AND r.status='running' AND r.ended_at IS NULL AND r.result->'managed_coding_exit' IS NOT NULL
   ${lock?'FOR UPDATE OF t,r':''}`,[taskId]);
 return rows.length===1?rows[0]:null;
}
function receiptMatches(task,identity) {
 const receipt=task?.receipt;
 return Boolean(identity&&receipt?.schema_version==='fleet-coding-inspect/v1'&&receipt.status==='exited'
  &&identityFields.every(key=>receipt[key]===identity[key])&&receipt.claimed_by===task.claimed_by
  &&receipt.claimed_at===task.claimed_at&&receipt.retry_safe===false&&Number.isInteger(receipt.exit_code)&&receipt.exit_code!==0
  &&(receipt.signal===null||/^SIG[A-Z0-9]{1,12}$/.test(receipt.signal??''))
  &&Number.isFinite(Date.parse(receipt.observed_at))&&Date.parse(receipt.observed_at)<=Date.now());
}
function validCandidate(candidate,task,identity) {
 return candidate?.schema_version===1&&candidate.stage==='candidate'&&candidate.task_id===task.id
  &&candidate.actor===task.claimed_by&&candidate.current_run_id===identity.run_id&&candidate.repo==='perfectuser21/cecelia'
  &&candidate.repo===identity.repo&&(candidate.branch==null||candidate.branch===identity.branch)
  &&Number.isSafeInteger(candidate.pr_number)&&candidate.pr_number>0
  &&candidate.pr_url===`https://github.com/perfectuser21/cecelia/pull/${candidate.pr_number}`
  &&typeof candidate.head_sha==='string'&&candidate.head_sha.length===40&&/^[a-f0-9]{40}$/.test(candidate.head_sha)
  &&candidate.pr_state==='OPEN'&&candidate.merged===false;
}
function samePr(pr,candidate,branch) {
 return pr?.url===candidate.pr_url&&pr.state==='OPEN'&&pr.headRefOid===candidate.head_sha
  &&pr.headRefName===branch&&pr.baseRefName==='main'&&pr.isCrossRepository===false&&!pr.mergeCommit&&!pr.mergedAt;
}
async function currentSafety(db,task,identity,initial) {
 const {rows}=await db.query(`SELECT 1 FROM tasks t WHERE t.id=$1 AND t.status='in_progress'
  AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz AND t.payload->>'current_run_id'=$4
  AND t.blocked_reason IS NULL AND t.blocked_at IS NULL AND t.blocked_until IS NULL
  AND (t.pr_url IS NULL OR t.pr_url=t.result#>>'{ship_candidate,pr_url}')
  AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
  AND NOT EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=t.id AND x.event_type IN ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
  AND NOT EXISTS(SELECT 1 FROM projection_commands x WHERE x.entity_id=t.id AND x.entity_type='tasks' AND x.command_type='cancel_requested')
  AND NOT EXISTS(SELECT 1 FROM callback_queue x WHERE x.processed_at IS NULL AND (x.task_id=t.id OR x.run_id IN (SELECT run_id FROM task_runs WHERE task_id=t.id)))
  AND NOT EXISTS(SELECT 1 FROM task_runs x WHERE x.task_id=t.id AND x.run_id<>$4 AND (x.ended_at IS NULL OR x.status NOT IN ('success','failed','timeout','cancelled')))
  AND NOT EXISTS(SELECT 1 FROM task_leases x WHERE x.task_id=t.id)
  AND NOT EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=t.id AND x.event_type='managed_pr_merge_reserved' AND x.payload->>'run_id'=$4)
  AND NOT EXISTS(SELECT 1 FROM task_events u WHERE u.event_type='managed_pr_update_reserved'
    AND u.payload->>'repo'=t.payload->>'base_repo' AND u.payload->>'pr_number'=t.result#>>'{ship_candidate,pr_number}'
    AND NOT EXISTS(SELECT 1 FROM task_events outcome WHERE outcome.task_id=u.task_id
      AND outcome.event_type IN ('managed_pr_update_verified','managed_pr_update_rejected') AND outcome.payload->>'action_id'=u.payload->>'action_id'))
  AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=t.id AND x.event_type='managed_coding_exit_reconciled' AND x.payload=$5::jsonb)
  AND ($6::boolean OR EXISTS(SELECT 1 FROM task_events d JOIN task_events a ON a.task_id=d.task_id AND a.event_type='managed_delivery_recovery_attempt'
    AND a.payload->>'attempt_id'=d.payload->>'attempt_id' WHERE d.task_id=t.id AND d.event_type='managed_delivery_deferred'
    AND d.payload->>'code'='VERIFIED_MERGE_GITHUB_PENDING' AND a.payload->>'run_id'=$4
    AND a.payload->>'claimer'=$2 AND (a.payload->>'claim_epoch')::timestamptz=$3::timestamptz
    AND a.payload->>'head_sha'=t.result#>>'{ship_candidate,head_sha}'))`,[task.id,task.claimed_by,task.claimed_at,identity.run_id,task.receipt,initial]);
 return rows.length===1;
}

export async function recoverOpenPrCandidateExit({pool,taskId,expected},{inspect=inspectManagedCodingRun,readPr=readCompletionPr,readRemote=readManagedPrResumeGithub,emit,transaction=defaultTransaction}={}) {
 if(!uuid(taskId))return absent();
 try {
  const first=await snapshot(pool,taskId),identity=binding(first,{allowCandidate:true});
  if(!first&&expected)return await replayBlocked(pool,taskId,expected);
  if(!receiptMatches(first,identity)||!validCandidate(first.result?.ship_candidate,first,identity))return absent();
  if(expected) {
   const match=await pool.query(`SELECT 1 FROM tasks WHERE id=$1 AND claimed_by=$2 AND claimed_at=$3::timestamptz
    AND payload->>'current_run_id'=$4 AND result#>>'{ship_candidate,head_sha}'=$5`,
    [taskId,expected.claimer,expected.claim_epoch,expected.run_id,expected.head_sha]);
   if(match.rowCount!==1)return absent();
  }
  const receipt=await inspect({pool,...identity});
  if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='exited'
   ||!identityFields.every(key=>receipt[key]===identity[key])||receipt.exit_code!==first.receipt.exit_code
   ||(receipt.signal??null)!==first.receipt.signal)return absent();
  const prUrl=`https://github.com/perfectuser21/cecelia/pull/${first.result.ship_candidate.pr_number}`;
  const before=await readPr(prUrl);
  if(!samePr(before,first.result.ship_candidate,identity.branch))return absent();
  const initial=initialObservation(first);
  const observation=initial??registeredObservation(first);
  const remote=observation?await readRemote(observation):null;
  const events=[];
  const result=await transaction(pool,async db=>{
   const gate=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired WHERE current_setting('transaction_isolation')='read committed'",[taskId]);
   if(gate.rows[0]?.acquired!==true)return absent();
   const current=await snapshot(db,taskId,true);if(!isDeepStrictEqual(current,first))return absent();
   await db.query('SELECT run_id FROM task_runs WHERE task_id=$1 FOR UPDATE',[taskId]);
   await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[taskId]);
   const prLock=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('managed_pr_update:'||$1::text,0)) AS acquired",
    [`${identity.repo}:${current.result.ship_candidate.pr_number}`]);
   if(prLock.rows[0]?.acquired!==true)return absent();
   if(!await currentSafety(db,current,identity,Boolean(observation)))return absent();
   let capability;
   if(initial) capability=await verifyInitialExit(db,current,remote,readRemote);
   else if(observation) capability=await verifyRegisteredExit(db,current,remote,readRemote);
   else {
   const manifest=await readManagedWorkspaceResumeReservation(db,taskId,identity.run_id);
   if(!manifest||!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(manifest.schema_version)
    ||manifest.claimed_by!==current.claimed_by)return absent();
   capability=await readManagedPrCandidateCapability(db,taskId,identity.run_id);
   if(!capability?.candidate||capability.candidate.head_sha!==current.result.ship_candidate.head_sha
    ||capability.candidate.pr_url!==current.result.ship_candidate.pr_url)return absent();
   }
   const [latest,signed]=await Promise.all([readPr(prUrl),inspect({pool:db,...identity})]);
   if(!samePr(latest,current.result.ship_candidate,identity.branch)||!isDeepStrictEqual(before,latest)
    ||signed?.schema_version!=='fleet-coding-inspect/v1'||signed.status!=='exited'
    ||!identityFields.every(key=>signed[key]===identity[key])||signed.exit_code!==receipt.exit_code
    ||(signed.signal??null)!==current.receipt.signal||!await currentSafety(db,current,identity,Boolean(observation)))return absent();
   const finished=await finishRun({runId:identity.run_id,status:'failed',exitCode:receipt.exit_code,
    artifacts:current.run_result?.artifacts,error:'managed_coding_worker_exited',result:{managed_coding_exit:current.receipt}},
   {pool:db,strict:true,emit:async(...args)=>events.push(args)});
   if(!finished.updated)throw Error('open_pr_exit_run_changed');
   const changed=await db.query(`UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited',blocked_at=NOW(),
     blocked_until=NULL,error_message=COALESCE(error_message,'managed_coding_worker_exited'),updated_at=NOW()
     WHERE id=$1 AND status='in_progress' AND claimed_by=$2 AND claimed_at=$3::timestamptz AND payload=$4::jsonb AND result=$5::jsonb`,
    [taskId,current.claimed_by,current.claimed_at,current.payload,current.result]);
   if(changed.rowCount!==1)throw Error('open_pr_exit_task_changed');
   const event={schema_version:'managed-open-pr-exit-blocked/v1',task_id:taskId,run_id:identity.run_id,
    claimed_by:current.claimed_by,claim_epoch:current.claimed_at,repo:identity.repo,branch:identity.branch,
    pr_number:capability.candidate.pr_number,pr_url:capability.candidate.pr_url,head_sha:capability.candidate.head_sha,
    candidate_sha256:capability.candidate.candidate_sha256,exit_code:receipt.exit_code};
   await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_open_pr_exit_blocked',$2)",[taskId,event]);
   if(observation)await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_initial_pr_archived',$2)",
    [taskId,{...event,schema_version:'managed-initial-pr-archive/v1',candidate:current.result.ship_candidate,
     rejection:capability.rejection,route_id:current.payload.routing_receipt_id,remote}]);
   return {status:'blocked',event};
  });
  if(result.status==='blocked')for(const args of events) {
   try {await (emit??(await import('../event-bus.js')).emit)(...args);}
   catch {console.warn('[managed-open-pr-exit] run event delivery failed');}
  }
  return result;
 } catch {return absent();}
}

async function replayBlocked(pool,taskId,expected) {
 const history=await readOpenPrExitHistory(pool,taskId);
 const matches=history.events.filter(e=>e.run_id===expected.run_id&&e.claimed_by===expected.claimer&&e.head_sha===expected.head_sha);
 if(matches.length!==1)return absent();
 const event=matches[0];
 const {rows}=await pool.query(`SELECT t.result->'ship_candidate' AS candidate FROM tasks t
  JOIN task_runs r ON r.task_id=t.id AND r.run_id=$4
  JOIN task_events e ON e.task_id=t.id AND e.event_type='managed_open_pr_exit_blocked' AND e.payload=$6::jsonb
  WHERE t.id=$1 AND t.status='blocked' AND t.blocked_reason='managed_coding_worker_exited'
   AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz AND t.payload->>'current_run_id'=$4
   AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
   AND t.result#>>'{ship_candidate,head_sha}'=$5 AND r.status='failed' AND r.ended_at IS NOT NULL
   AND r.error_message='managed_coding_worker_exited'`,[taskId,expected.claimer,expected.claim_epoch,expected.run_id,expected.head_sha,event]);
 if(rows.length!==1||managedCandidateDigest(rows[0].candidate)!==event.candidate_sha256)return absent();
 return {status:'blocked',event};
}

export async function readOpenPrExitHistory(pool,taskId) {
 if(!uuid(taskId))throw new TypeError('invalid task');
 const {rows}=await pool.query(`SELECT e.payload FROM task_events e JOIN task_runs r ON r.task_id=e.task_id AND r.run_id=e.payload->>'run_id'
  WHERE e.task_id=$1 AND e.event_type='managed_open_pr_exit_blocked' AND e.payload->>'task_id'=$1::text
   AND e.payload->>'schema_version'='managed-open-pr-exit-blocked/v1' AND r.status='failed' AND r.ended_at IS NOT NULL
   AND r.error_message='managed_coding_worker_exited' AND r.result#>>'{managed_coding_exit,run_id}'=r.run_id
   AND r.result#>>'{managed_coding_exit,claimed_by}'=e.payload->>'claimed_by'
   AND (r.result#>>'{managed_coding_exit,claimed_at}')::timestamptz=(e.payload->>'claim_epoch')::timestamptz
   AND r.result->'exit_code'=e.payload->'exit_code'
   AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=e.task_id AND x.event_type='managed_coding_exit_reconciled' AND x.payload=r.result->'managed_coding_exit')
   AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=e.task_id AND x.event_type IN ('managed_pr_candidate_recorded','managed_initial_pr_archived')
    AND x.payload->>'run_id'=r.run_id AND x.payload->>'candidate_sha256'=e.payload->>'candidate_sha256'
    AND (x.payload->>'claim_epoch')::timestamptz=(e.payload->>'claim_epoch')::timestamptz)
   ORDER BY e.created_at,e.id`,[taskId]);
 return {task_id:taskId,events:rows.map(row=>row.payload)};
}
