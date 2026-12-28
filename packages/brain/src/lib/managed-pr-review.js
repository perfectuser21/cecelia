import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateNoChangeInput,lockResearchAuthority} from './no-change-review.js';
import {readCodingSelection} from './coding-pathway-completion.js';
import {readManagedPrCandidateCapability,managedCandidateDigest} from './managed-pr-candidate-write.js';
import {lockManagedPrOriginal} from './managed-pr-merge.js';
import {validOperatorReview} from './managed-pr-review-evidence.js';
import {inspectManagedCodingRun} from '../execution-directory/coding-worker.js';
import {createManagedPrBudget} from './managed-pr-budget.js';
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
function eventFields(event) {
 let input;try{input=JSON.parse(event.request_json);}catch{fail();}
 const report=approval(input),r=report.independent_review;
 const fields=['schema_version','permit_id','approval_id','task_id','run_id','claimed_by','claim_epoch','authority_id','authority_actor','authority_epoch',
  'repo','branch','pr_number','pr_url','head_sha','main_sha','old_candidate_sha256','report_sha256','verifier','verdict','thread_id','parent_thread_id',
  'depth','agent_path','model','effort','turn_context_sha256','criteria','issued_at','expires_at','request_json','request_sha256'];
 if(Object.keys(event).sort().join(',')!==fields.sort().join(',')||event.schema_version!=='managed-pr-review-authorized/v1'||!uuid(event.permit_id)||event.task_id!==input.task_id
  ||event.run_id!==input.run_id||event.claimed_by!==input.claimer||event.claim_epoch!==input.claim_epoch
  ||event.authority_id!==input.authority_id||event.authority_actor!==input.authority_claimer||event.authority_epoch!==input.authority_epoch
  ||event.request_sha256!==hash(input)||event.approval_id!==report.approval_id||event.old_candidate_sha256!==report.old_candidate_sha256
  ||!isDeepStrictEqual(event.criteria,report.criteria)||!validOperatorReview(r,input,event)
  ||event.report_sha256!==r.report_sha256||event.verifier!==r.verifier||event.verdict!==r.verdict
  ||event.thread_id!==r.thread_id||event.parent_thread_id!==r.parent_thread_id||event.depth!==r.depth||event.agent_path!==r.agent_path
  ||event.model!==r.model||event.effort!==r.effort||event.turn_context_sha256!==r.turn_context_sha256
  ||event.pr_url!==`https://github.com/${event.repo}/pull/${event.pr_number}`||!/^cp-[A-Za-z0-9._-]+$/.test(event.branch??'')
  ||!Number.isFinite(Date.parse(event.issued_at))||Date.parse(event.expires_at)-Date.parse(event.issued_at)!==600000)fail();
 return {input,report};
}
async function livePermit(db,taskId,runId) {
 const {rows}=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized'
  AND payload->>'run_id'=$2 ORDER BY created_at,id`,[taskId,runId]);
 const open=[];
 for(const row of rows){const e=row.payload;eventFields(e);if(e.task_id!==taskId||e.run_id!==runId)fail();
  const used=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'permit_id'=$2",[taskId,e.permit_id]);
  if(used.rowCount>1)fail();if(used.rowCount){const p=used.rows[0].payload;if(!p||Object.keys(p).sort().join(',')!=='new_candidate_sha256,permit_id,run_id,schema_version,task_id'||p.schema_version!=='managed-pr-review-consumed/v1'||p.task_id!==taskId||p.run_id!==runId||p.permit_id!==e.permit_id||!/^[a-f0-9]{64}$/.test(p.new_candidate_sha256??''))fail();}
  else if(Date.parse(e.expires_at)>Date.now())open.push(e);}
 if(open.length>1)fail();return open[0]??null;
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
  const review=report.independent_review,issued=Date.now();
  const event={schema_version:'managed-pr-review-authorized/v1',permit_id:randomUUID(),approval_id:report.approval_id,task_id:input.task_id,run_id:input.run_id,
   claimed_by:input.claimer,claim_epoch:input.claim_epoch,authority_id:input.authority_id,authority_actor:input.authority_claimer,authority_epoch:input.authority_epoch,
   repo:c.repo,branch:c.branch,pr_number:c.pr_number,pr_url:c.pr_url,head_sha:c.head_sha,main_sha:c.main_sha,old_candidate_sha256:c.candidate_sha256,
   report_sha256:review.report_sha256,verifier:review.verifier,verdict:review.verdict,thread_id:review.thread_id,parent_thread_id:review.parent_thread_id,
   depth:review.depth,agent_path:review.agent_path,model:review.model,effort:review.effort,turn_context_sha256:review.turn_context_sha256,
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
 const keys=['permit_id','task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url','head_sha','main_sha','old_candidate_sha256',
  'report_sha256','verifier','verdict','thread_id','parent_thread_id','depth','agent_path','model','effort','turn_context_sha256','criteria','expires_at'];
 return {schema_version:'managed-pr-review-permit/v1',...Object.fromEntries(keys.map(key=>[key,event[key]]))};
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
