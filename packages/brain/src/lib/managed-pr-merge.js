import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {validateNoChangeInput,lockResearchAuthority} from './no-change-review.js';
import {readManagedPrShippingReadiness} from './managed-pr-shipping-readiness.js';
import {submitManagedPrMerge,verifyManagedPrMerge} from './managed-pr-merge-github.js';
import {createManagedPrBudget} from './managed-pr-budget.js';
import {verifyGitHubCandidate} from './managed-github-candidate.js';
import {readCandidateF1Impact} from '../f1-authority-source/candidate-impact.js';
import {inspectManagedCodingRun} from '../execution-directory/coding-worker.js';
import {validOperatorReview} from './managed-pr-review-evidence.js';

const fail=()=>{throw Object.assign(Error('MANAGED_PR_MERGE_UNCONFIRMED'),{code:'MANAGED_PR_MERGE_UNCONFIRMED'});};
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const sha=v=>/^[a-f0-9]{40}$/.test(v??'');
const uuid=v=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v??'');

function approved(input) {
 const report=validateNoChangeInput(input);let intent;
 if(typeof report?.intent_json!=='string'||Buffer.byteLength(report.intent_json)>4096
  ||Buffer.from(report.intent_json,'utf8').toString('utf8')!==report.intent_json)fail();
 try{intent=JSON.parse(report.intent_json);}catch{fail();}
 if(JSON.stringify(intent)+'\n'!==report.intent_json
  ||Object.keys(report).sort().join(',')!=='approved_by,independent_review,intent_json,intent_sha256,schema_version,verdict'
  ||report.schema_version!=='managed-pr-merge-approval/v1'||report.verdict!=='APPROVED'||report.approved_by!==input.authority_claimer
  ||!intent||Object.keys(intent).join(',')!=='schema_version,task_id,run_id,claimed_by,claim_epoch,repo,branch,pr_number,pr_url,head_sha,main_sha,candidate_sha256'
  ||intent.schema_version!=='managed-pr-merge-intent/v1'||intent.task_id!==input.task_id||intent.run_id!==input.run_id
  ||intent.claimed_by!==input.claimer||intent.claim_epoch!==input.claim_epoch||intent.repo!=='perfectuser21/cecelia'
  ||!Number.isSafeInteger(intent.pr_number)||intent.pr_number<1||intent.pr_url!==`https://github.com/${intent.repo}/pull/${intent.pr_number}`
  ||!sha(intent.head_sha)||!sha(intent.main_sha)||!/^[a-f0-9]{64}$/.test(intent.candidate_sha256??'')
  ||!/^cp-[A-Za-z0-9._-]+$/.test(intent.branch??'')
  ||report.intent_sha256!==createHash('sha256').update(report.intent_json,'utf8').digest('hex'))fail();
 const review=report.independent_review;
 if(!validOperatorReview(review,input,intent))fail();
 return {intent,report};
}

async function verifyOperatorReview(db,input,intent,review,options) {
 const {readManagedPrReviewCompletion}=await import('./managed-pr-review.js');
 const completed=await readManagedPrReviewCompletion(db,input.task_id,input.run_id,{...options,mergeReview:review});
 if(!completed||completed.candidate_sha256!==intent.candidate_sha256||completed.report_sha256!==review.report_sha256)fail();
}

export async function lockManagedPrOriginal(db,input) {
 const task=await db.query(`SELECT id FROM tasks WHERE id=$1 AND status='in_progress' AND executor_kind='external-worker'
  AND task_type='codex_dev' AND claimed_by=$2 AND claimed_at=$3::timestamptz AND payload->>'current_run_id'=$4 FOR UPDATE`,
 [input.task_id,input.claimer,input.claim_epoch,input.run_id]);if(task.rowCount!==1)fail();
 const run=await db.query("SELECT run_id FROM task_runs WHERE task_id=$1 AND run_id=$2 AND status='running' AND ended_at IS NULL FOR UPDATE",[input.task_id,input.run_id]);if(run.rowCount!==1)fail();
 await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[input.task_id]);
 const leases=await db.query(`SELECT count(*)::int AS n,count(*) FILTER (WHERE source='claim' AND claimer=$2
  AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()+interval '45 seconds')::int AS valid
  FROM task_leases WHERE task_id=$1`,[input.task_id,input.claimer,input.claim_epoch]);
 if(leases.rows[0].n!==0&&(leases.rows[0].n!==1||leases.rows[0].valid!==1))fail();
}

function matches(intent,ready,now) {
 return ready?.schema_version==='managed-pr-shipping-readiness/v1'
  && ['task_id','run_id','claimed_by','claim_epoch','repo','branch','pr_number','pr_url','head_sha','main_sha','candidate_sha256']
   .every(key=>ready[key]===intent[key]) && Date.parse(ready.expires_at)>now();
}

export async function readManagedPrMergeStatus(pool,{taskId,actionId,runId}) {
 if(!uuid(taskId)||Boolean(actionId)===Boolean(runId)||(actionId&&!uuid(actionId))||(runId&&!uuid(runId)))fail();
 const reservations=await pool.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved'
  AND (($2::text IS NOT NULL AND payload->>'action_id'=$2) OR ($3::text IS NOT NULL AND payload->>'run_id'=$3))`,[taskId,actionId??null,runId??null]);
 if(!reservations.rowCount)return {status:'not_found'};if(reservations.rowCount!==1)fail();
 const r=reservations.rows[0].payload;let original;try{original=JSON.parse(r.request_json);}catch{fail();}
 const {intent}=approved(original);actionId=r.action_id;
 if(Object.keys(r).sort().join(',')!=='action_id,authority_actor,authority_epoch,authority_id,claim_epoch,claimed_by,head_sha,intent_file_sha256,intent_sha256,main_sha,request_json,request_sha256,run_id,schema_version,task_id'
  ||!uuid(actionId)||r.schema_version!=='managed-pr-merge-reserved/v1'||r.task_id!==taskId||r.task_id!==original.task_id
  ||r.run_id!==original.run_id||r.claimed_by!==original.claimer||r.claim_epoch!==original.claim_epoch
  ||r.authority_id!==original.authority_id||r.authority_actor!==original.authority_claimer||r.authority_epoch!==original.authority_epoch
  ||r.head_sha!==intent.head_sha||r.main_sha!==intent.main_sha||r.request_sha256!==hash(original)||r.intent_sha256!==hash(intent)
  ||r.intent_file_sha256!==JSON.parse(original.report).intent_sha256)fail();
 const verified=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_verified' AND payload->>'action_id'=$2",[taskId,actionId]);
 if(verified.rowCount>1)fail();if(!verified.rowCount)return {status:'pending',action_id:actionId};
 const p=verified.rows[0].payload;
 if(!p||Object.keys(p).sort().join(',')!=='action_id,head_sha,merge_sha,run_id,schema_version,task_id'
  ||p.schema_version!=='managed-pr-merge-verified/v1'||p.task_id!==taskId||p.action_id!==actionId||p.run_id!==r.run_id||p.head_sha!==r.head_sha||!sha(p.merge_sha))fail();
 return {status:'verified',action_id:actionId,merge_sha:p.merge_sha};
}

export async function mergeManagedPr({pool,input},options={}) {
 const start=performance.now();
 let stage='approval';
 const diagnose=()=>console.warn('[managed-pr-merge]',{stage,elapsed_ms:Math.round(performance.now()-start)});
 const now=options.now??Date.now,deadline=now()+Math.min(options.timeoutMs??90000,90000);
 let approval,client,requestHash;
 try {
  approval=approved(input);requestHash=hash(input);
  stage='connection';
  client=await pool.connect();
 } catch(error){diagnose();throw error;}
 const {intent,report}=approval,held=[];let reserved;
 const ready=options.readiness??readManagedPrShippingReadiness,submit=options.submit??submitManagedPrMerge,verify=options.verify??verifyManagedPrMerge;
 const budget=createManagedPrBudget(client,{deadline,network:options.githubOptions,now}),{db,fetchFn,githubOptions}=budget;
 const {tokenFn}=githubOptions;
 const custom=options.readinessOptions??{};
 const readinessOptions={...custom,now,reservationOptions:{...custom.reservationOptions,githubOptions},ciOptions:githubOptions,
  inspect:custom.inspect??(args=>inspectManagedCodingRun({...args,fetchFn})),
  gateOptions:{...custom.gateOptions,transaction:async(_pool,_id,fn)=>fn(db),
   verifyPull:custom.gateOptions?.verifyPull??((identity,base,branch)=>verifyGitHubCandidate(identity,base,branch,{tokenFn,fetchFn,signal:budget.signal})),
   readCandidateImpact:custom.gateOptions?.readCandidateImpact??((pool,identity)=>readCandidateF1Impact(pool,identity,{resolveToken:tokenFn,fetchFn}))}};
 const acquire=async()=>{
  await lockResearchAuthority(db,input);
  const lease=await db.query(`SELECT count(*)::int AS n,count(*) FILTER (WHERE source='claim' AND claimer=$2
   AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()+interval '45 seconds')::int AS valid
   FROM task_leases WHERE task_id=$1`,[input.authority_id,input.authority_claimer,input.authority_epoch]);
  if(lease.rows[0].n!==0&&(lease.rows[0].n!==1||lease.rows[0].valid!==1))fail();
  await lockManagedPrOriginal(db,input);
 };
 try {
  stage='authority';
  for(const id of [input.task_id,input.authority_id].sort()){
   const r=await db.query("SELECT pg_try_advisory_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[id]);
   if(!r.rows[0]?.acquired)fail();held.push(id);
  }
  await db.query('BEGIN');await acquire();
  const previous=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved' AND payload->>'run_id'=$2",[input.task_id,input.run_id]);
  if(previous.rowCount){if(previous.rowCount!==1||previous.rows[0].payload.request_sha256!==requestHash)fail();
   const actionId=previous.rows[0].payload.action_id,status=await readManagedPrMergeStatus(db,{taskId:input.task_id,actionId});
   await db.query('COMMIT');return status;}
  // 先在原审批锁下核验已消费的独验原件，再生成仅有效 15 秒的实时就绪证明。
  stage='reservation_review';
  await verifyOperatorReview(db,input,intent,report.independent_review,readinessOptions);
  stage='reservation_readiness';
  const first=await ready(db,input.task_id,input.run_id,readinessOptions);
  stage='reservation';
  await acquire();
  if(!matches(intent,first,now))fail();
  const reservation={schema_version:'managed-pr-merge-reserved/v1',action_id:randomUUID(),task_id:input.task_id,run_id:input.run_id,
   claimed_by:input.claimer,claim_epoch:input.claim_epoch,authority_id:input.authority_id,authority_actor:input.authority_claimer,
   authority_epoch:input.authority_epoch,head_sha:intent.head_sha,main_sha:intent.main_sha,request_sha256:requestHash,
   intent_sha256:hash(intent),intent_file_sha256:JSON.parse(input.report).intent_sha256,request_json:JSON.stringify(input)};
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_merge_reserved',$2)",[input.task_id,reservation]);
  await db.query('COMMIT');reserved=reservation;
  stage='submission_authority';
  await db.query('BEGIN');await acquire();
  stage='submission_review';
  await verifyOperatorReview(db,input,intent,report.independent_review,readinessOptions);
  stage='submission_readiness';
  const latest=await ready(db,input.task_id,input.run_id,readinessOptions);
  if(!isDeepStrictEqual(first.required_checks,latest?.required_checks))fail();
  stage='submission_recheck';
  await acquire(); // Recheck both leases and stop immediately before the one-shot request.
  const fresh=()=>{if(!matches(intent,latest,now))fail();};
  fresh();
  stage='submit';
  let merged;try {merged=await submit({repo:intent.repo,pr:intent.pr_number,head:intent.head_sha},
   {...githubOptions,fetchFn:(...args)=>{fresh();return fetchFn(...args);}});}
  catch {diagnose();await db.query('ROLLBACK');return {status:'pending',action_id:reservation.action_id};}
  stage='merge_readback';
  try {await verify({repo:intent.repo,pr:intent.pr_number,head:intent.head_sha,branch:intent.branch,main:intent.main_sha,merge_sha:merged.merge_sha},githubOptions);}
  catch {diagnose();await db.query('ROLLBACK');return {status:'pending',action_id:reservation.action_id};}
  stage='merge_receipt';
  await acquire();
  const proof={schema_version:'managed-pr-merge-verified/v1',action_id:reservation.action_id,task_id:input.task_id,run_id:input.run_id,
   head_sha:intent.head_sha,merge_sha:merged.merge_sha};
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_pr_merge_verified',$2)",[input.task_id,proof]);
  await db.query('COMMIT');return {status:'verified',action_id:reservation.action_id,merge_sha:merged.merge_sha};
 } catch(error){budget.abort(error);await budget.settle();await budget.cleanup('ROLLBACK').catch(()=>{});diagnose();if(reserved)return {status:'pending',action_id:reserved.action_id};throw error;}
 finally {budget.close();await budget.settle();
  for(const id of held.reverse())await budget.cleanup("SELECT pg_advisory_unlock(hashtextextended('headed_task_owner:'||$1::text,0))",[id]).catch(()=>{});client.release();}
}
