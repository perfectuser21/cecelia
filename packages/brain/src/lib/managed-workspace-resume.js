import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateNoChangeInput, lockNoChangeSource } from './no-change-review.js';
import { readResumeHistory, verifyResumeActivation } from './managed-resume-history.js';
import { readTaskCodingSelection } from './coding-pathway-completion.js';
import { identityFields } from './managed-coding-exit-identity.js';
import { noRuntimeWriter } from './coding-slot-history.js';
import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
import { directorRequestOptions } from '../workflow-foundation/director.js';
import { digest as requestDigest } from '../orchestrator/commander-decision.js';
import { readManagedResumeGithub } from './managed-resume-github.js';
import { hasWorkspaceResumeAuthority, workspaceResumeProjectGate } from './managed-workspace-resume-authority.js';
import { readManagedWorkspaceResume } from './managed-workspace-resume-read.js';
import { hasManagedCodingCapacity } from './managed-coding-pause.js';
import { MANAGED_CODING_LIVE_SQL, runtimeOwners } from './slot-ownership-count.js';
import { calculateSlotBudget } from '../slot-allocator.js';
import { dispatchCodingLaunch, inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { verifyWorkspaceResumeActivation } from './managed-workspace-resume-history.js';
import { readFixedGitFile } from '../workflow-authoring/fixed-git-source.js';
import { validateWorkspaceReport } from './managed-workspace-resume-evidence.js';

const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
const hash=value=>createHash('sha256').update(value).digest('hex');
const hex=x=>/^[a-f0-9]{64}$/.test(x??'');
async function currentRelease() {
 const commit=process.env.GIT_SHA;
 if(!/^[a-f0-9]{40}$/.test(commit??'')) fail();
 const source=path=>readFixedGitFile({repo:'perfectuser21/cecelia',revision:commit,path:`packages/brain/scripts/codex-bridge/${path}`});
 const [runner,skill,usage]=await Promise.all([source('runner.sh'),source('coding-skill.sh'),source('managed-usage.sh')]);
 if(typeof runner!=='string'||typeof skill!=='string'||typeof usage!=='string'
   ||!usage.includes('managed-workspace-resume/v1')||!usage.includes('managed_workspace_resume_unconfirmed')
   ||!runner.includes('coding-skill.sh')||!runner.includes('source "$SCRIPT_DIR/managed-usage.sh" --workspace-restore')) fail();
 return {commit,runner_sha256:hash(runner),coding_skill_sha256:hash(skill),managed_usage_sha256:hash(usage)};
}
async function loadSource(db,input,release) {
 const source=await lockNoChangeSource(db,input);if(source.replay)fail();
 const {task,report}=source,p=task.payload,opts=directorRequestOptions(p),selection=readTaskCodingSelection(task);
 if(!selection||selection.actor!==task.claimed_by||opts==null||!Array.isArray(p.depends_on)||typeof task.description!=='string'
   ||p.director_request!==true||p.director_request_hash!==requestDigest({kind:'coding',area_id:task.area_id,project_id:task.project_id,
     request_id:p.director_request_id,title:task.title,goal:task.description,depends_on:p.depends_on,...opts})) fail();
 validateWorkspaceReport(input,task,report,release);
 const history=await readResumeHistory(db,task,input.run_id,{allowWorkspaceChain:true});
 for(let i=0;i<history.length;i++) {
  const entry=history[i];
  if(entry.activation)await verifyResumeActivation(db,task,entry);
  if(entry.workspaceActivation)await verifyWorkspaceResumeActivation(db,task,entry,history[i+1],i+1);
 }
 const leases=await db.query('SELECT 1 FROM task_leases WHERE task_id=$1',[task.id]);if(leases.rowCount)fail();
 return {...source,history};
}
async function reserveSeat(db,limit) {
 const {rows:[row]}=await db.query(`SELECT COUNT(*)::int AS count FROM tasks WHERE (${MANAGED_CODING_LIVE_SQL})
   OR (task_type='codex_dev' AND claimed_by IS NOT NULL AND (status='queued' OR (status='in_progress' AND executor_kind IS NULL)))`);
 return row.count<limit;
}
/** A reservation is durable before transport; a lost response never causes another start. */
export async function activateManagedWorkspaceResume({pool,input},options={}) {
 validateNoChangeInput(input);
 const inspect=options.inspect??inspectManagedCodingRun,remote=options.readRemote??readManagedResumeGithub,
  owners=options.readOwners??runtimeOwners,authority=options.checkAuthority,
  budgetFn=options.budget??calculateSlotBudget,project=options.projectGate??workspaceResumeProjectGate,
  seat=options.reserveSeat??reserveSeat,launch=options.launch??dispatchCodingLaunch,releaseFn=options.readRelease??currentRelease;
 const requestHash=hash(JSON.stringify(input)),db=await pool.connect(),held=[];let reserved=false,newRun;
 try {
  for(const id of [input.task_id,input.authority_id].sort()) {
   const {rows:[r]}=await db.query("SELECT pg_try_advisory_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[id]);
   if(!r?.acquired)fail();held.push(id);
  }
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  const prior=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,old_run_id}'=$2",[input.task_id,input.run_id]);
  if(prior.rowCount) {
   if(prior.rowCount!==1||prior.rows[0].payload.request_sha256!==requestHash)fail();
   await db.query('COMMIT');return {status:'reserved',replay:true,run_id:prior.rows[0].payload.manifest.new_run_id};
  }
  const release=await releaseFn();
  if(!/^[a-f0-9]{40}$/.test(release?.commit??'')||!hex(release.runner_sha256)||!hex(release.coding_skill_sha256)||!hex(release.managed_usage_sha256))fail();
  const initial=await loadSource(db,input,release);await db.query('COMMIT');
  const before=await owners();if(!before?.ok)fail();
  const verifyExit=async()=>{for(const {identity,receipt} of initial.history){const live=await inspect({pool,...identity});
   if(live?.schema_version!=='fleet-coding-inspect/v1'||live.status!=='exited'
    ||!identityFields.every(key=>live[key]===identity[key])||live.exit_code!==receipt.exit_code||(live.signal??null)!==receipt.signal)fail();}};
  const p=initial.task.payload,remoteInput={repo:p.base_repo,branch:p.branch,base:p.base_sha};
  await verifyExit();const first=await remote(remoteInput);await verifyExit();if(!isDeepStrictEqual(first,await remote(remoteInput)))fail();
  const budget=await budgetFn();if(!hasManagedCodingCapacity(budget))fail();
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('managed_coding_dispatch',0))");
  if(!await seat(db,budget.managedCoding.max))fail();
  if(initial.task.project_id){const lock=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('project_dispatch:'||$1::uuid::text,0)) AS acquired",[initial.task.project_id]);if(!lock.rows[0]?.acquired)fail();}
  const fresh=await loadSource(db,input,release);if(!isDeepStrictEqual(fresh,initial))fail();
  const after=await owners();if(!after?.ok||!noRuntimeWriter(before,after,input.task_id,input.run_id,Object.fromEntries(initial.history.map(x=>[x.identity.run_id,true]))))fail();
  const lease=await db.query(`SELECT 1 FROM task_leases WHERE task_id=$1 AND source='claim' AND claimer=$2
    AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()`,[input.authority_id,input.authority_claimer,input.authority_epoch]);
  if(fresh.authorityHasLease?lease.rowCount!==1:lease.rowCount!==0)fail();
  newRun=randomUUID();
  const oldIdentity=initial.history.at(-1).identity;
  const manifest={schema_version:'managed-workspace-resume/v1',task_id:input.task_id,old_run_id:input.run_id,
    old_machine_id:oldIdentity.machine_id,old_account_id:oldIdentity.account_id,new_run_id:newRun,
    claimed_by:input.claimer,claim_epoch:input.claim_epoch,repo:p.base_repo,branch:p.branch,base_sha:p.base_sha,
    scope:p.director_coding_scope,files:fresh.report.files,review_evidence:{schema_version:'managed-workspace-review-evidence/v1',
      base_sha:p.base_sha,history_run_count:initial.history.length,latest_exit_code:initial.history.at(-1).receipt.exit_code,
      workspace_clean:fresh.report.workspace_inspection.clean,evidence_sha256:fresh.report.workspace_inspection.evidence_sha256,
      ...(fresh.report.operator_verified_inventory===undefined?{}:{operator_verified_inventory:fresh.report.operator_verified_inventory})}};
  const changed=await db.query(`UPDATE tasks SET status='in_progress',blocked_reason=NULL,blocked_at=NULL,blocked_until=NULL,
    blocked_detail=NULL,error_message=NULL,updated_at=now(),payload=payload||jsonb_build_object('current_run_id',$4::text,'run_status','triggered','run_triggered_at',now())
    WHERE id=$1 AND status='blocked' AND claimed_by=$2 AND claimed_at=$3::timestamptz AND payload->>'current_run_id'=$5 RETURNING *`,
   [input.task_id,input.claimer,input.claim_epoch,newRun,input.run_id]);if(changed.rowCount!==1)fail();
  if(!await hasWorkspaceResumeAuthority(db,changed.rows[0],manifest.files,authority?{scopedAuthority:authority}:{})
    ||!await project(db,changed.rows[0],true))fail();
  await db.query("INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')",[input.task_id,newRun,{workspace_resume_reserved:true}]);
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_workspace_resume_reserved',$2)",
   [input.task_id,{manifest,route_id:p.routing_receipt_id,selection_sha256:hash(JSON.stringify(initial.task.result.coding_pathway_selection)),
    evidence_sha256:fresh.report.workspace_inspection.evidence_sha256,
    ...(fresh.report.operator_verified_inventory===undefined?{}:{operator_verified_inventory:fresh.report.operator_verified_inventory}),request_sha256:requestHash,request_json:JSON.stringify(input),authority_id:input.authority_id,authority_actor:input.authority_claimer,authority_epoch:input.authority_epoch,report:input.report,remote:first}]);
  await db.query('COMMIT');reserved=true;
  const beforeStart=async()=>{const manifestRead=await readManagedWorkspaceResume(db,input.task_id,newRun,{checkAuthority:authority});if(!isDeepStrictEqual(manifestRead,manifest))fail();};
  let receipt;
  try { receipt=await launch({pool,task:changed.rows[0],runId:newRun,branch:p.branch,beforeStart}); }
  catch {return {status:'unknown',run_id:newRun};}
  const confirmed=(receipt?.schema_version==='fleet-coding-start/v1'&&['accepted','already_accepted'].includes(receipt.status))
    ||(receipt?.schema_version==='fleet-coding-inspect/v1'&&['submitted','running','exited'].includes(receipt.status));
  if(!confirmed||receipt.task_id!==input.task_id||receipt.run_id!==newRun||receipt.repo!==p.base_repo||receipt.branch!==p.branch
    ||receipt.machine_id!=='us-mac-m4'||!/^team[1-6]$/.test(receipt.account_id??'')) return {status:'unknown',run_id:newRun};
  const saved=await db.query(`UPDATE task_runs r SET context=context||jsonb_build_object('coding_launch',$3::jsonb)
    FROM tasks t WHERE r.task_id=$1 AND r.run_id=$2 AND r.status='running' AND r.ended_at IS NULL
    AND r.context->'workspace_resume_reserved'='true'::jsonb AND NOT (r.context ? 'coding_launch')
    AND t.id=r.task_id AND t.status='in_progress' AND t.claimed_by=$4 AND t.claimed_at=$5::timestamptz
    AND t.payload->>'current_run_id'=$2 RETURNING r.id`,[input.task_id,newRun,receipt,input.claimer,input.claim_epoch]);
  return {status:saved.rowCount===1?(receipt.schema_version==='fleet-coding-start/v1'?'accepted':'confirmed'):'unknown',run_id:newRun};
 } catch(error) {await db.query('ROLLBACK').catch(()=>{});if(reserved)return {status:'unknown',run_id:newRun};throw error;}
 finally {for(const id of held.reverse())await db.query("SELECT pg_advisory_unlock(hashtextextended('headed_task_owner:'||$1::text,0))",[id]).catch(()=>{});db.release();}
}
