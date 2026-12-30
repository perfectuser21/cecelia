import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateNoChangeInput,lockResearchAuthority} from './no-change-review.js';
import {readCodingSelection} from './coding-pathway-completion.js';
import {readManagedPrCandidateCapability,managedCandidateDigest} from './managed-pr-candidate-write.js';
import {lockManagedPrOriginal} from './managed-pr-merge.js';
import {validOperatorReview,readReviewRoute} from './managed-pr-review-evidence.js';
import {inspectManagedCodingRun} from '../execution-directory/coding-worker.js';
import {createManagedPrBudget} from './managed-pr-budget.js';
import {launchIdentity} from './managed-coding-exit-identity.js';
const fail=()=>{throw Object.assign(Error('MANAGED_PR_REVIEW_UNCONFIRMED'),{code:'MANAGED_PR_REVIEW_UNCONFIRMED'});};
const uuid=v=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v??'');
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');

function approval(input) {
 const r=validateNoChangeInput(input);
 if(!r||Object.keys(r).sort().join(',')!=='approval_id,approved_by,criteria,independent_review,old_candidate_sha256,schema_version,verdict'
  ||r.schema_version!=='managed-pr-review-approval/v1'||r.verdict!=='APPROVED'||r.approved_by!==input.authority_claimer
  ||!uuid(r.approval_id)||!/^[a-f0-9]{64}$/.test(r.old_candidate_sha256??'')||!Array.isArray(r.criteria)||!r.criteria.length
  ||!r.criteria.every(x=>typeof x==='string'&&x.trim()&&x.length<=4096)||new Set(r.criteria).size!==r.criteria.length)fail();
 return r;
}
function matchesRoute(review,route) {
 return route&&review.model===route.model&&review.effort===route.reasoning_effort&&review.service_tier===route.service_tier;
}
function eventFields(event) {
 let input;try{input=JSON.parse(event.request_json);}catch{fail();}
 const report=approval(input),r=report.independent_review;
 const fields=['schema_version','permit_id','approval_id','task_id','run_id','claimed_by','claim_epoch','authority_id','authority_actor','authority_epoch',
  'repo','branch','pr_number','pr_url','head_sha','main_sha','old_candidate_sha256','report_sha256','verifier','verdict','thread_id','parent_thread_id',
  'depth','agent_path','model','effort','turn_context_sha256','criteria','issued_at','expires_at','request_json','request_sha256'];
 if(r?.service_tier==='fast')fields.push('service_tier','thread_settings_sha256');
 if(Object.hasOwn(event,'model_route'))fields.push('model_route');
 if(Object.keys(event).sort().join(',')!==fields.sort().join(',')||event.schema_version!=='managed-pr-review-authorized/v1'||!uuid(event.permit_id)||event.task_id!==input.task_id
  ||event.run_id!==input.run_id||event.claimed_by!==input.claimer||event.claim_epoch!==input.claim_epoch
  ||event.authority_id!==input.authority_id||event.authority_actor!==input.authority_claimer||event.authority_epoch!==input.authority_epoch
  ||event.request_sha256!==hash(input)||event.approval_id!==report.approval_id||event.old_candidate_sha256!==report.old_candidate_sha256
  ||!isDeepStrictEqual(event.criteria,report.criteria)||!validOperatorReview(r,input,event)
  ||event.report_sha256!==r.report_sha256||event.verifier!==r.verifier||event.verdict!==r.verdict
  ||event.thread_id!==r.thread_id||event.parent_thread_id!==r.parent_thread_id||event.depth!==r.depth||event.agent_path!==r.agent_path
  ||event.service_tier!==r.service_tier||event.thread_settings_sha256!==r.thread_settings_sha256
  ||event.model!==r.model||event.effort!==r.effort||event.turn_context_sha256!==r.turn_context_sha256
  ||event.pr_url!==`https://github.com/${event.repo}/pull/${event.pr_number}`||!/^cp-[A-Za-z0-9._-]+$/.test(event.branch??'')
  ||!Number.isFinite(Date.parse(event.issued_at))||Date.parse(event.expires_at)-Date.parse(event.issued_at)!==600000)fail();
 return {input,report};
}
async function checkReviewRoute(db,event) {
 const route=await readReviewRoute(db,event.task_id);
 if(!matchesRoute(event,route)||!isDeepStrictEqual(event.model_route,route))fail();
}
async function livePermit(db,taskId,runId) {
 const {rows}=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized'
  AND payload->>'run_id'=$2 ORDER BY created_at,id`,[taskId,runId]);
 const open=[];
 for(const row of rows){const e=row.payload;eventFields(e);if(e.task_id!==taskId||e.run_id!==runId)fail();
  const used=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'permit_id'=$2",[taskId,e.permit_id]);
  if(used.rowCount>1)fail();if(used.rowCount){const p=used.rows[0].payload;if(!p||Object.keys(p).sort().join(',')!=='new_candidate_sha256,permit_id,run_id,schema_version,task_id'||p.schema_version!=='managed-pr-review-consumed/v1'||p.task_id!==taskId||p.run_id!==runId||p.permit_id!==e.permit_id||!/^[a-f0-9]{64}$/.test(p.new_candidate_sha256??''))fail();}
  else if(Date.parse(e.expires_at)>Date.now())open.push(e);}
 if(open.length>1)fail();
 if(open.length)await checkReviewRoute(db,open[0]);
 return open[0]??null;
}
async function lockPermitAuthority(db,event) {
 const {input}=eventFields(event);
 const held=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[input.authority_id]);
 if(!held.rows[0]?.acquired)fail();await lockResearchAuthority(db,input);
}
async function readPermitAuthority(pool,event) {
 const client=await pool.connect();try{await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='5s'");
  await lockPermitAuthority(client,event);await client.query('COMMIT');
 } catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
export async function authorizeManagedPrReview({pool,input},options={}) {
 const deadline=Date.now()+(options.timeoutMs??30000),report=approval(input),client=await pool.connect();
 const budget=createManagedPrBudget(client,{deadline,network:options.githubOptions}),{db}=budget;
 const reservationOptions={...options.reservationOptions,githubOptions:budget.githubOptions};
 try {
  await db.query('BEGIN');
  for(const id of [input.task_id,input.authority_id].sort()) {const r=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[id]);if(!r.rows[0]?.acquired)fail();}
  await lockResearchAuthority(db,input);await lockManagedPrOriginal(db,input);
  const route=await readReviewRoute(db,input.task_id);
  if(!matchesRoute(report.independent_review,route))fail();
  const capability=options.readCapability??readManagedPrCandidateCapability;
  const first=await capability(db,input.task_id,input.run_id,reservationOptions),c=first?.candidate;
  if(!c||first.claimed_by!==input.claimer||first.claim_epoch!==input.claim_epoch||c.candidate_sha256!==report.old_candidate_sha256
   ||!validOperatorReview(report.independent_review,input,c))fail();
  const {rows}=await db.query("SELECT result->'coding_pathway_selection' AS selection FROM tasks WHERE id=$1",[input.task_id]);
  const selection=readCodingSelection(rows[0]?.selection);if(!selection||!isDeepStrictEqual(selection.acceptance,report.criteria))fail();
  const active=await livePermit(db,input.task_id,input.run_id);
  if(active){if(active.request_sha256!==hash(input))fail();await db.query('COMMIT');return {status:'authorized',permit_id:active.permit_id,replay:true};}
  const prior=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'approval_id'=$2",[input.task_id,report.approval_id]);
  if(prior.rowCount){if(prior.rowCount!==1||prior.rows[0].payload.request_sha256!==hash(input))fail();eventFields(prior.rows[0].payload);
   await db.query('COMMIT');return {status:'expired',permit_id:prior.rows[0].payload.permit_id};}
  const launch=(await db.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[input.task_id,input.run_id])).rows[0]?.launch;
  const inspect=options.inspect??inspectManagedCodingRun;
  const receipt=await inspect({pool:db,task_id:input.task_id,run_id:input.run_id,repo:c.repo,branch:c.branch,machine_id:launch?.machine_id,account_id:launch?.account_id,fetchFn:budget.fetchFn});
  if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running'
   ||!isDeepStrictEqual(first,await capability(db,input.task_id,input.run_id,reservationOptions)))fail();
  await lockResearchAuthority(db,input);await lockManagedPrOriginal(db,input);
  if(!isDeepStrictEqual(route,await readReviewRoute(db,input.task_id)))fail();
  const review=report.independent_review,issued=Date.now();
  const event={schema_version:'managed-pr-review-authorized/v1',model_route:route,permit_id:randomUUID(),approval_id:report.approval_id,task_id:input.task_id,run_id:input.run_id,
   claimed_by:input.claimer,claim_epoch:input.claim_epoch,authority_id:input.authority_id,authority_actor:input.authority_claimer,authority_epoch:input.authority_epoch,
   repo:c.repo,branch:c.branch,pr_number:c.pr_number,pr_url:c.pr_url,head_sha:c.head_sha,main_sha:c.main_sha,old_candidate_sha256:c.candidate_sha256,
   report_sha256:review.report_sha256,verifier:review.verifier,verdict:review.verdict,thread_id:review.thread_id,parent_thread_id:review.parent_thread_id,
   depth:review.depth,agent_path:review.agent_path,model:review.model,effort:review.effort,turn_context_sha256:review.turn_context_sha256,
   ...(review.service_tier&&{service_tier:review.service_tier,thread_settings_sha256:review.thread_settings_sha256}),
   criteria:report.criteria,issued_at:new Date(issued).toISOString(),expires_at:new Date(issued+600000).toISOString(),request_json:JSON.stringify(input),request_sha256:hash(input)};
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_review_authorized',$2)",[input.task_id,event]);
  await db.query('COMMIT');return {status:'authorized',permit_id:event.permit_id};
 } catch(error){budget.abort(error);await budget.settle();await budget.cleanup('ROLLBACK').catch(()=>{});throw error;}
 finally{budget.close();await budget.settle();client.release();}
}

export async function readManagedPrReviewPermit(pool,taskId,runId,options={}) {
 if(!uuid(taskId)||!uuid(runId))fail();const c=await (options.readCapability??readManagedPrCandidateCapability)(pool,taskId,runId,options.reservationOptions);
 if(!c?.candidate)fail();
 const launch=(await pool.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[taskId,runId])).rows[0]?.launch;
 const receipt=await (options.inspect??inspectManagedCodingRun)({pool,task_id:taskId,run_id:runId,repo:c.candidate.repo,branch:c.candidate.branch,machine_id:launch?.machine_id,account_id:launch?.account_id});
 if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running'
  ||!isDeepStrictEqual(c,await (options.readCapability??readManagedPrCandidateCapability)(pool,taskId,runId,options.reservationOptions)))fail();
 const event=await livePermit(pool,taskId,runId);if(!event)return null;
 if(Date.parse(event.expires_at)<=Date.now())fail();
 await readPermitAuthority(pool,event);
 if(!c?.candidate||c.candidate.candidate_sha256!==event.old_candidate_sha256||c.claimed_by!==event.claimed_by||c.claim_epoch!==event.claim_epoch
  ||!['repo','branch','pr_number','pr_url','head_sha','main_sha'].every(key=>c.candidate[key]===event[key]))fail();
 if(!isDeepStrictEqual(c,await (options.readCapability??readManagedPrCandidateCapability)(pool,taskId,runId,options.reservationOptions)))fail();
 await checkReviewRoute(pool,event);
 const keys=['permit_id','task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url','head_sha','main_sha','old_candidate_sha256',
  'report_sha256','verifier','verdict','thread_id','parent_thread_id','depth','agent_path','model','effort','turn_context_sha256','criteria','expires_at'];
 if(event.service_tier)keys.push('service_tier','thread_settings_sha256');
 return {schema_version:'managed-pr-review-permit/v1',...Object.fromEntries(keys.map(key=>[key,event[key]]))};
}

// Verify the original protected review, its source reservation and a fresh signed exit.
export async function verifyPriorManagedReview(db,task,oldCandidate,manifest,remote,options={}) {
 options.signal?.throwIfAborted();
 const oldRun=oldCandidate?.current_run_id,chain=options._chain??{seen:new Set(),bytes:0};
 const charge=value=>{chain.bytes+=Buffer.byteLength(JSON.stringify(value??null));if(chain.bytes>1048576)fail();};
 charge(oldCandidate);if(chain.seen.has(oldRun))fail();chain.seen.add(oldRun);
 const outgoing=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_rebound' AND payload->>'old_run_id'=$2",[task.id,oldRun]);
 if(outgoing.rowCount>1||(outgoing.rowCount===1&&outgoing.rows[0].payload?.run_id!==manifest.new_run_id)
  ||(options.requireNoOutgoing===true&&chain.seen.size===1&&outgoing.rowCount))fail();
 if(!uuid(oldRun)||oldRun!==manifest.old_run_id||oldCandidate.task_id!==task.id||oldCandidate.actor!==manifest.claimed_by
  ||oldCandidate.repo!==manifest.repo||oldCandidate.branch!==manifest.branch||oldCandidate.pr_number!==remote.number
  ||oldCandidate.pr_url!==remote.url||oldCandidate.head_sha!==remote.head)fail();
 const oldDigest=managedCandidateDigest(oldCandidate);
 const recorded=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2 AND payload->>'candidate_sha256'=$3",[task.id,oldRun,oldDigest]);
 if(recorded.rowCount!==1)fail();
 const reservations=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2",[task.id,oldRun]);
 if(reservations.rowCount!==1)fail();const priorEvent=reservations.rows[0].payload,prior=priorEvent?.manifest;charge(priorEvent);
 let request;try{request=JSON.parse(priorEvent.request_json);}catch{fail();}
 if(typeof priorEvent.request_json!=='string'||createHash('sha256').update(priorEvent.request_json).digest('hex')!==priorEvent.request_sha256
  ||priorEvent.selection_sha256!==createHash('sha256').update(JSON.stringify(task.result?.coding_pathway_selection)).digest('hex')
  ||priorEvent.route_id!==task.payload?.routing_receipt_id||!isDeepStrictEqual(priorEvent.remote,prior?.pr)
  ||request.task_id!==task.id||request.run_id!==prior?.old_run_id||request.claimer!==prior?.claimed_by
  ||request.claim_epoch!==prior?.claim_epoch||request.report!==priorEvent.report||request.authority_id!==priorEvent.authority_id
  ||request.authority_claimer!==priorEvent.authority_actor||request.authority_epoch!==priorEvent.authority_epoch)fail();
 if(!prior||!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(prior.schema_version)
  ||prior.task_id!==task.id||prior.new_run_id!==oldRun||prior.claimed_by!==manifest.claimed_by
  ||prior.repo!==manifest.repo||prior.branch!==manifest.branch||prior.base_sha!==manifest.base_sha
  ||!isDeepStrictEqual(prior.scope,manifest.scope)||prior.pr?.number!==remote.number||prior.pr?.url!==remote.url)fail();
 const same=await db.query('SELECT $1::timestamptz=$2::timestamptz AS same',[prior.claim_epoch,manifest.claim_epoch]);
 if(same.rows[0]?.same!==true||recorded.rows[0].payload.claim_epoch!==prior.claim_epoch)fail();
 await livePermit(db,task.id,oldRun);
 const used=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[task.id,oldRun]);
 const rebounds=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_rebound' AND payload->>'run_id'=$2",[task.id,oldRun]);
 const refreshed=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_refreshed' AND payload->>'run_id'=$2",[task.id,oldRun]);
 const recordedPayload=recorded.rows[0].payload,recordedKeys=Object.keys(recordedPayload).sort().join(',');
 if(!['candidate_sha256,claim_epoch,run_id','candidate_sha256,claim_epoch,rebound_from,run_id','candidate_sha256,claim_epoch,refreshed_from,run_id'].includes(recordedKeys)
  ||(Object.hasOwn(recordedPayload,'rebound_from')?(rebounds.rowCount!==1||recordedPayload.rebound_from!==rebounds.rows[0]?.payload?.old_run_id):(rebounds.rowCount!==0&&!used.rowCount))
  ||(Object.hasOwn(recordedPayload,'refreshed_from')?(refreshed.rowCount!==1||recordedPayload.refreshed_from!==refreshed.rows[0]?.payload?.old_run_id):refreshed.rowCount!==0)
  ||used.rowCount>1||rebounds.rowCount>1||refreshed.rowCount>1)fail();charge(used.rows);charge(rebounds.rows);charge(refreshed.rows);
 if(refreshed.rowCount) {
  const {verifyRefreshOrigin}=await import('./managed-pr-candidate-refresh.js');
  await verifyRefreshOrigin(db,task,oldCandidate,prior,remote,recordedPayload,{...options,_chain:chain});
 }

 let permitId=null,reportSha=null,event=null,priorDigest=null;
 if(used.rowCount) {
  if(used.rows[0].payload?.new_candidate_sha256!==oldDigest)fail();
  permitId=used.rows[0].payload.permit_id;
  if(rebounds.rowCount) {
   const link=rebounds.rows[0].payload;
   if(!link||Object.keys(link).sort().join(',')!=='claim_epoch,head_sha,main_sha,new_candidate_sha256,old_candidate,old_candidate_sha256,old_run_id,permit_id,report_sha256,run_id,schema_version,task_id'
    ||link.schema_version!=='managed-pr-candidate-rebound/v1'||link.task_id!==task.id||link.run_id!==oldRun
    ||link.claim_epoch!==prior.claim_epoch||link.head_sha!==remote.head||link.main_sha!==remote.main)fail();
   const parent=await verifyPriorManagedReview(db,task,link.old_candidate,prior,remote,{...options,_chain:chain});
   if(!['old_run_id','old_candidate_sha256','permit_id','report_sha256','head_sha','main_sha'].every(key=>parent[key]===link[key]))fail();
   priorDigest=link.new_candidate_sha256;
  }
 } else if(rebounds.rowCount) {
  const link=rebounds.rows[0].payload;
  if(!link||Object.keys(link).sort().join(',')!=='claim_epoch,head_sha,main_sha,new_candidate_sha256,old_candidate,old_candidate_sha256,old_run_id,permit_id,report_sha256,run_id,schema_version,task_id'
   ||link.schema_version!=='managed-pr-candidate-rebound/v1'||link.task_id!==task.id||link.run_id!==oldRun
   ||link.claim_epoch!==prior.claim_epoch||link.new_candidate_sha256!==oldDigest||link.head_sha!==remote.head||link.main_sha!==remote.main)fail();
  const {current_run_id:_previousRun,recorded_at:_previousTime,...previousRest}=link.old_candidate??{};
  const {current_run_id:_run,recorded_at:_time,...currentRest}=oldCandidate;
  if(!isDeepStrictEqual(previousRest,currentRest))fail();
  const parent=await verifyPriorManagedReview(db,task,link.old_candidate,prior,remote,{...options,_chain:chain});
  if(!['old_run_id','old_candidate_sha256','permit_id','report_sha256','head_sha','main_sha'].every(key=>parent[key]===link[key]))fail();
  permitId=link.permit_id;reportSha=link.report_sha256;
 }
 if(permitId!==null) {
  const authorized=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'permit_id'=$2",[task.id,permitId]);
  if(authorized.rowCount!==1)fail();event=authorized.rows[0].payload;charge(event);const {report}=eventFields(event);
  await checkReviewRoute(db,event);
  const selection=readCodingSelection(task.result?.coding_pathway_selection);
  if(event.task_id!==task.id||event.claimed_by!==manifest.claimed_by||event.claim_epoch!==prior.claim_epoch
   ||(used.rowCount&&event.run_id!==oldRun)||(priorDigest!==null&&event.old_candidate_sha256!==priorDigest)||(reportSha&&reportSha!==event.report_sha256)
   ||event.repo!==remote.repo||event.branch!==remote.branch||event.pr_number!==remote.number||event.pr_url!==remote.url
   ||event.head_sha!==remote.head||event.main_sha!==remote.main||!selection||!isDeepStrictEqual(selection.acceptance,report.criteria)
   ||!Array.isArray(oldCandidate.evidence)||!oldCandidate.evidence.some(item=>item?.sha256===event.report_sha256&&item.verifier===event.verifier
     &&item.head_sha===event.head_sha&&item.base_sha===event.main_sha&&item.result===event.verdict&&item.command==='native subagent review')
   ||!report.criteria.every(key=>oldCandidate.dod_evidence?.[key]===event.report_sha256))fail();
 } else if(reportSha!==null||prior.pr.main!==remote.main||!Array.isArray(oldCandidate.evidence)
  ||oldCandidate.evidence.some(item=>item?.verifier))fail();
 const rows=await db.query("SELECT context->'coding_launch' AS launch,result->'managed_coding_exit' AS receipt,status,ended_at,started_at<=ended_at AND ended_at<=(SELECT started_at FROM task_runs WHERE task_id=$1 AND run_id=$3) AS chronological FROM task_runs WHERE task_id=$1 AND run_id=$2",[task.id,oldRun,manifest.new_run_id]);
 const row=rows.rows[0],launch=row?.launch,exit=row?.receipt;charge(row);
 if(!launchIdentity(task,oldRun,launch,{allowWorkspaceInspect:true}))fail();
 if(rows.rowCount!==1||row.status!=='failed'||!row.ended_at||row.chronological!==true||exit?.schema_version!=='fleet-coding-inspect/v1'||exit.status!=='exited'||exit.retry_safe!==false
  ||!['task_id','run_id','repo','branch','machine_id','account_id'].every(key=>exit[key]===launch?.[key])
  ||exit.task_id!==task.id||exit.run_id!==oldRun||exit.repo!==manifest.repo||exit.branch!==manifest.branch
  ||exit.claimed_by!==manifest.claimed_by||!Number.isInteger(exit.exit_code)||exit.exit_code===0)fail();
 const epoch=await db.query('SELECT $1::timestamptz=$2::timestamptz AS same',[exit.claimed_at,manifest.claim_epoch]);if(epoch.rows[0]?.same!==true)fail();
 const exits=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$2",[task.id,oldRun]);
 if(exits.rowCount!==1||!isDeepStrictEqual(exits.rows[0].payload,exit))fail();
 const inspect=options.inspect??inspectManagedCodingRun;
 const fresh=await inspect({pool:db,shippingRead:options.shippingRead===true,task_id:task.id,run_id:oldRun,repo:exit.repo,branch:exit.branch,machine_id:exit.machine_id,account_id:exit.account_id,...(options.fetchFn?{fetchFn:options.fetchFn}:{})});
 options.signal?.throwIfAborted();
 if(fresh?.schema_version!=='fleet-coding-inspect/v1'||fresh.status!=='exited'||fresh.exit_code!==exit.exit_code||fresh.signal!==exit.signal
  ||!['task_id','run_id','repo','branch','machine_id','account_id'].every(key=>fresh[key]===exit[key]))fail();
 return {old_run_id:oldRun,old_candidate_sha256:oldDigest,permit_id:event?.permit_id??null,report_sha256:event?.report_sha256??null,head_sha:remote.head,main_sha:remote.main};
}

// A completed review is read from protected events; it never reuses a permit or writes a candidate.
export async function readManagedPrReviewCompletion(pool,taskId,runId,options={}) {
 if(!uuid(taskId)||!uuid(runId))fail();
 const capability=options.readCapability??readManagedPrCandidateCapability;
 const read=()=>capability(pool,taskId,runId,{...options.reservationOptions,shippingRead:true});
 const first=await read(),c=first?.candidate;if(!c)fail();
 const run=await pool.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[taskId,runId]);
 const launch=run.rows[0]?.launch;
 const receipt=await (options.inspect??inspectManagedCodingRun)({pool,shippingRead:true,task_id:taskId,run_id:runId,repo:c.repo,branch:c.branch,machine_id:launch?.machine_id,account_id:launch?.account_id});
 if(run.rowCount!==1||receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running')fail();
 await livePermit(pool,taskId,runId);
 const used=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[taskId,runId]);
 const rebound=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_rebound' AND payload->>'run_id'=$2",[taskId,runId]);
 if(!used.rowCount&&!rebound.rowCount){
  const records=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2 AND payload->>'candidate_sha256'=$3",[taskId,runId,c.candidate_sha256]);
  if(records.rowCount!==1||Object.hasOwn(records.rows[0].payload,'rebound_from'))fail();return null;
 }
 if(used.rowCount>1||rebound.rowCount>1)fail();
 let consumed,sourceRun=runId,rebindDigest=null;
 if(rebound.rowCount) {
  const r=rebound.rows[0].payload;
  if(!r||Object.keys(r).sort().join(',')!=='claim_epoch,head_sha,main_sha,new_candidate_sha256,old_candidate,old_candidate_sha256,old_run_id,permit_id,report_sha256,run_id,schema_version,task_id'
   ||r.schema_version!=='managed-pr-candidate-rebound/v1'||r.task_id!==taskId||r.run_id!==runId||r.claim_epoch!==first.claim_epoch
   ||(!used.rowCount&&r.new_candidate_sha256!==c.candidate_sha256)||r.head_sha!==c.head_sha||r.main_sha!==c.main_sha)fail();
  const tasks=await pool.query('SELECT * FROM tasks WHERE id=$1',[taskId]);if(tasks.rowCount!==1)fail();
  const {readManagedWorkspaceResumeReservation}=await import('./managed-workspace-resume-read.js');
  const m=await readManagedWorkspaceResumeReservation(pool,taskId,runId,options.reservationOptions);
  const remote={repo:c.repo,branch:c.branch,number:c.pr_number,url:c.pr_url,head:c.head_sha,main:c.main_sha};
  const proof=await verifyPriorManagedReview(pool,tasks.rows[0],r.old_candidate,m,remote,{...options,shippingRead:true});
  if(!['old_run_id','old_candidate_sha256','permit_id','report_sha256','head_sha','main_sha'].every(key=>r[key]===proof[key]))fail();
  const {current_run_id:_oldRun,recorded_at:_oldTime,...oldRest}=r.old_candidate;
  const current=tasks.rows[0].result?.ship_candidate,{current_run_id:_newRun,recorded_at:_newTime,...newRest}=current??{};
  if(!used.rowCount&&!isDeepStrictEqual(oldRest,newRest))fail();
  rebindDigest=r.new_candidate_sha256;
  if(used.rowCount)consumed=used.rows[0].payload;
  else {
   if(r.permit_id===null&&r.report_sha256===null){if(!isDeepStrictEqual(first,await read()))fail();return null;}
   consumed={permit_id:r.permit_id,new_candidate_sha256:r.new_candidate_sha256};sourceRun=r.old_run_id;
  }
 } else consumed=used.rows[0].payload;
 const authorized=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'permit_id'=$2",[taskId,consumed?.permit_id]);
 if(authorized.rowCount!==1)fail();const event=authorized.rows[0].payload;const {report}=eventFields(event);
 if(consumed.new_candidate_sha256!==c.candidate_sha256||((!rebound.rowCount||used.rowCount)&&event.run_id!==sourceRun)
  ||(used.rowCount&&rebindDigest!==null&&event.old_candidate_sha256!==rebindDigest)||event.task_id!==taskId
  ||event.claimed_by!==first.claimed_by||event.claim_epoch!==first.claim_epoch
  ||!['repo','branch','pr_number','pr_url','head_sha','main_sha'].every(key=>event[key]===c[key]))fail();
 await checkConsumedCandidate(pool,taskId,runId,event,report,consumed,options.mergeReview);
 if(!isDeepStrictEqual(first,await read()))fail();
 await checkReviewRoute(pool,event);
 const keys=['task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url','head_sha','main_sha','permit_id','report_sha256'];
 return {schema_version:'managed-pr-review-completed/v1',...Object.fromEntries(keys.map(key=>[key,event[key]])),run_id:runId,candidate_sha256:c.candidate_sha256};
}

export async function consumeManagedPrReview(db,task,candidate,manifest,remote) {
 const previous=task.result?.ship_candidate,oldEvidence=previous?.evidence??[],nextEvidence=candidate?.evidence??[];
 const added=nextEvidence.filter(item=>item?.verifier&&!oldEvidence.some(old=>isDeepStrictEqual(old,item)));
 if(!added.length)return;
 if(!previous||added.length!==1||!Array.isArray(oldEvidence)||!Array.isArray(nextEvidence))fail();
 const event=await livePermit(db,task.id,manifest.new_run_id);if(!event||Date.parse(event.expires_at)<=Date.now())fail();
 await lockPermitAuthority(db,event);
 const {report}=eventFields(event),item=added[0];
 if(event.old_candidate_sha256!==managedCandidateDigest(previous)||event.claimed_by!==manifest.claimed_by||event.claim_epoch!==manifest.claim_epoch
  ||!['repo','branch','pr_number','pr_url','head_sha','main_sha'].every(k=>event[k]===({repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,main_sha:remote.main})[k])
  ||Object.keys(item).sort().join(',')!=='base_sha,command,head_sha,path,result,sha256,verifier'
  ||item.sha256!==event.report_sha256||item.verifier!==event.verifier||item.head_sha!==event.head_sha||item.base_sha!==event.main_sha||item.result!==event.verdict
  ||typeof item.path!=='string'||!item.path.startsWith('/')||item.path.includes('/../')||/[\r\n\0]/.test(item.path)
  ||!item.path.endsWith(`/.managed-pr-review-${event.report_sha256}.txt`)||item.command!=='native subagent review')fail();
 const {evidence:oldFiles,dod_evidence:oldDod,facts:oldFacts,recorded_at:oldTime,...oldRest}=previous,
  {evidence:newFiles,dod_evidence:newDod,facts:newFacts,recorded_at:newTime,...newRest}=candidate;
 if(!isDeepStrictEqual(oldRest,newRest)||!isDeepStrictEqual(newFiles,[...oldFiles,item])
  ||!Array.isArray(oldFacts)||!isDeepStrictEqual(newFacts,oldFacts.includes('native subagent review')?oldFacts:[...oldFacts,'native subagent review'])
  ||typeof oldTime!=='string'||typeof newTime!=='string'||!Number.isFinite(Date.parse(newTime))
  ||!isDeepStrictEqual(newDod,{...(oldDod??{}),...Object.fromEntries(report.criteria.map(k=>[k,event.report_sha256]))}))fail();
 await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_review_consumed',$2)",
  [task.id,{schema_version:'managed-pr-review-consumed/v1',permit_id:event.permit_id,task_id:task.id,run_id:manifest.new_run_id,new_candidate_sha256:managedCandidateDigest(candidate)}]);
}

async function checkConsumedCandidate(pool,taskId,runId,event,report,consumed,mergeReview) {
 if(mergeReview) {
  if(!isDeepStrictEqual(mergeReview,{...report.independent_review,run_id:runId}))fail();
  await lockPermitAuthority(pool,event);
 } else await readPermitAuthority(pool,event);
 const rows=await pool.query("SELECT result->'ship_candidate' AS candidate,result->'coding_pathway_selection' AS selection FROM tasks WHERE id=$1",[taskId]);
 const candidate=rows.rows[0]?.candidate,selection=readCodingSelection(rows.rows[0]?.selection);
 if(rows.rowCount!==1||managedCandidateDigest(candidate)!==consumed.new_candidate_sha256||!selection
  ||!isDeepStrictEqual(selection.acceptance,report.criteria)||!Array.isArray(candidate.evidence)
  ||!candidate.evidence.some(item=>item?.sha256===event.report_sha256&&item.verifier===event.verifier
   &&item.head_sha===event.head_sha&&item.base_sha===event.main_sha&&item.result===event.verdict&&item.command==='native subagent review')
  ||!report.criteria.every(key=>candidate.dod_evidence?.[key]===event.report_sha256)
 )fail();
}

// 合并后只核对本轮已消费的独验原件，不要求已退出的 Worker 仍在线。
export async function verifyMergedReview(db,intent,review,approvalInput) {
 const {task_id:id,run_id:run,candidate_sha256}=intent;
 if(!review||await livePermit(db,id,run))fail();
 const used=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[id,run]);
 if(used.rowCount!==1)fail();
 const consumed=used.rows[0].payload;
 const authorized=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'permit_id'=$2",[id,consumed.permit_id]);
 if(authorized.rowCount!==1)fail();
 const event=authorized.rows[0].payload,{report}=eventFields(event);
 if(event.authority_id!==approvalInput.authority_id||event.authority_actor!==approvalInput.authority_claimer
  ||event.authority_epoch!==approvalInput.authority_epoch
  ||!['task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url','head_sha','main_sha'].every(k=>event[k]===intent[k])
  ||consumed.new_candidate_sha256!==candidate_sha256)fail();
 for(const digest of [event.old_candidate_sha256,candidate_sha256]) {
  const record=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_candidate_recorded' AND payload->>'run_id'=$2 AND payload->>'candidate_sha256'=$3",[id,run,digest]);
  if(record.rowCount!==1||record.rows[0].payload.claim_epoch!==intent.claim_epoch)fail();
 }
 await checkConsumedCandidate(db,id,run,event,report,consumed,review);
 await checkReviewRoute(db,event);
 return {permit_id:event.permit_id,request_sha256:event.request_sha256,report_sha256:event.report_sha256};
}
