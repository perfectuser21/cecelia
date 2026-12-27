import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lockNoChangeSource, validateNoChangeInput } from './no-change-review.js';
import { identityFields } from './managed-coding-exit-identity.js';
import { noRuntimeWriter } from './coding-slot-history.js';
import { digest as requestDigest } from '../orchestrator/commander-decision.js';
import { directorRequestOptions } from '../workflow-foundation/director.js';
import { readManagedResumeGithub } from './managed-resume-github.js';

const deny = () => { throw Object.assign(Error('MANAGED_RESUME_UNCONFIRMED'), {code:'MANAGED_RESUME_UNCONFIRMED'}); };
const hash = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
function verifyReport(input, task, report) {
  const w=report?.workspace_inspection, l=report?.lineage_inspection, review=report?.evidence_review;
  if (report?.schema_version!=='managed-resume-review/v1' || report.task_id!==task.id
    || report.run_id!==input.run_id || report.claimer!==input.claimer || report.claim_epoch!==input.claim_epoch
    || report.approved_by!==input.authority_claimer || report.verdict!=='PASS'
    || w?.actor!==input.authority_claimer || w.repo!==task.payload.base_repo || w.branch!==task.payload.branch
    || w.head!==task.payload.base_sha || w.clean!==true || !text(w.path) || !w.path.startsWith('/')
    || l?.actor!==input.authority_claimer || l.task_id!==task.id || l.run_id!==input.run_id
    || l.claimer!==input.claimer || l.claim_epoch!==input.claim_epoch || l.verified!==true
    || review?.actor!==input.authority_claimer || review.result!=='PASS' || review.method!=='sha256'
    || !Array.isArray(review.entries) || ![w,l].every(e=>text(e.evidence) && digest(e.evidence_sha256)
      && review.entries.some(x=>x?.ref===e.evidence && x.sha256===e.evidence_sha256 && x.verified===true))) deny();
}
async function checkSource(db,input) {
  const source=await lockNoChangeSource(db,input);
  if (source.replay) deny();
  const {task}=source;
  verifyReport(input,task,source.report);
  const p=task.payload, options=directorRequestOptions(p);
  if (options==null || !Array.isArray(p.depends_on) || typeof task.description!=='string'
    || p.director_request!==true || p.director_request_hash!==requestDigest({kind:'coding',area_id:task.area_id,
      project_id:task.project_id,request_id:p.director_request_id,title:task.title,goal:task.description,
      depends_on:p.depends_on,...options})) deny();
  if ((task.result != null && (typeof task.result !== 'object' || Array.isArray(task.result)
    || Object.keys(task.result).length!==0)) || task.pr_url || task.pr_status || task.pr_merged_at) deny();
  const check=await db.query(`SELECT 1 FROM task_runs r WHERE r.task_id=$1 AND r.run_id=$2
    AND (r.result - ARRAY['exit_code','managed_coding_exit','artifacts'])='{}'::jsonb
    AND COALESCE(r.result->'artifacts','[]'::jsonb)='[]'::jsonb
    AND NOT EXISTS(SELECT 1 FROM task_runs x WHERE x.task_id=r.task_id AND x.run_id<>r.run_id)
    AND NOT EXISTS(SELECT 1 FROM task_leases l WHERE l.task_id=r.task_id)
    AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=r.task_id AND e.event_type='managed_resume_activated')`,[task.id,input.run_id]);
  if (check.rowCount!==1) deny();
  return source;
}
async function gate(db,input) {
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  for(const id of [input.task_id,input.authority_id].sort()) {
    const lock=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0)) AS acquired",[id]);
    if(lock.rows[0]?.acquired!==true) deny();
  }
}
export async function activateManagedResume({pool,input},{inspect,readRemote,readOwners}={}) {
  validateNoChangeInput(input);
  const inspectRun=inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  const remote=readRemote ?? readManagedResumeGithub;
  const owners=readOwners ?? (await import('./slot-ownership-count.js')).runtimeOwners;
  const requestHash=hash(JSON.stringify(input));
  const db=await pool.connect();
  try {
    await gate(db,input);
    const prior=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[input.task_id]);
    if(prior.rowCount) {
      if(prior.rowCount!==1 || prior.rows[0].payload?.request_sha256!==requestHash) deny();
      await db.query('COMMIT'); return {status:'activated',replay:true};
    }
    const initial=await checkSource(db,input);
    await db.query('COMMIT');
    const before=await owners(); if(!before?.ok) deny();
    const verifyExit=async()=>{
      const live=await inspectRun({pool,...initial.identity});
      if(live?.schema_version!=='fleet-coding-inspect/v1' || live.status!=='exited'
        || !identityFields.every(key=>live[key]===initial.identity[key])
        || live.exit_code!==initial.task.exit_receipt.exit_code || (live.signal??null)!==initial.task.exit_receipt.signal) deny();
    };
    const p=initial.task.payload, remoteInput={repo:p.base_repo,branch:p.branch,base:p.base_sha};
    await verifyExit(); const first=await remote(remoteInput); await verifyExit();
    if(!isDeepStrictEqual(first,await remote(remoteInput))) deny();
    await gate(db,input);
    const fresh=await checkSource(db,input);
    if(!isDeepStrictEqual(fresh,initial)) deny();
    await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[input.task_id]);
    if((await db.query('SELECT 1 FROM task_leases WHERE task_id=$1',[input.task_id])).rowCount) deny();
    const after=await owners();
    if(!after?.ok || !noRuntimeWriter(before,after,input.task_id,input.run_id,{})) deny();
    const lease=await db.query(`SELECT 1 FROM task_leases WHERE task_id=$1 AND source='claim' AND claimer=$2
      AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()`,
    [input.authority_id,input.authority_claimer,input.authority_epoch]);
    if(fresh.authorityHasLease ? lease.rowCount!==1 : lease.rowCount!==0) deny();
    const changed=await db.query(`UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL,executor_kind=NULL,
      started_at=NULL,blocked_reason=NULL,blocked_at=NULL,blocked_until=NULL,blocked_detail=NULL,error_message=NULL,
      payload=payload-ARRAY['current_run_id','run_id','run_status','run_triggered_at','last_run_result'],updated_at=NOW()
      WHERE id=$1 AND status='blocked' AND claimed_by=$2 AND claimed_at=$3::timestamptz
        AND payload->>'current_run_id'=$4 RETURNING id`,[input.task_id,input.claimer,input.claim_epoch,input.run_id]);
    if(changed.rowCount!==1) deny();
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_resume_activated',$2)",
      [input.task_id,{request_sha256:requestHash,actor:input.authority_claimer,authority_id:input.authority_id,
        claimer:input.claimer,claim_epoch:input.claim_epoch,run_id:input.run_id,report:input.report,remote:first}]);
    await db.query('COMMIT'); return {status:'activated'};
  } catch(error) { await db.query('ROLLBACK').catch(()=>{}); throw error; }
  finally {db.release();}
}
