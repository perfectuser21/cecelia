import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {managedCandidateDigest} from './managed-pr-candidate-write.js';
import {readManagedPrMergeStatus} from './managed-pr-merge.js';
import {lockResearchAuthority} from './no-change-review.js';
import {machineAuthority} from './director-machine-authority.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const pid=z.int().min(2).max(2147483647);
const time=z.iso.datetime({offset:true});
export const machineReadReviewSchema=z.strictObject({
 schema_version:z.literal('managed-machine-read-review/v1'),verdict:z.literal('APPROVED'),
 approved_by:z.string().min(1).max(256),authority_id:z.uuid(),authority_epoch:z.string().min(1).max(128),
 action_id:z.uuid(),merge_sha:z.string().regex(/^[a-f0-9]{40}$/),request_sha256:digest,
 intent_sha256:digest,intent_file_sha256:digest,attempt_id:z.uuid(),wait_started_at:time,wait_ended_at:time,
 waiting_pid:pid,blocking_pid:pid,
}).refine(r=>r.waiting_pid!==r.blocking_pid&&Date.parse(r.wait_started_at)<Date.parse(r.wait_ended_at));
function fail() {
 const code='VERIFIED_MERGE_MACHINE_REVIEW_UNCONFIRMED';
 throw Object.assign(Error(code),{code});
}
const same=(a,b)=>{if(!isDeepStrictEqual(a,b))fail();};

// 等待时段和阻塞进程由独立审批人核实。服务端以数据库时间逐次核验，不接收自报预算。
async function verifyFailures(db,task,review,limit) {
 const identity={claimer:task.claimed_by,claim_epoch:task.claimed_at,run_id:task.payload.current_run_id,head_sha:task.result.ship_candidate.head_sha};
 const {rows}=await db.query(`SELECT a.payload AS attempt,d.payload AS outcome,extract(epoch from a.created_at) AS started,extract(epoch from d.created_at) AS ended,
  a.created_at<=d.created_at AND d.created_at<=clock_timestamp()-interval '2 minutes'
   AND (lag(d.created_at) OVER (ORDER BY a.created_at) IS NULL OR a.created_at>=lag(d.created_at) OVER (ORDER BY a.created_at)+interval '2 minutes') AS ordered,
  $3::timestamptz>=a.created_at AND $4::timestamptz<=d.created_at AS within_attempt,
  (SELECT count(*) FROM task_events x WHERE x.task_id=a.task_id AND x.event_type='managed_delivery_recovery_attempt'
    AND x.payload->>'attempt_id'=a.payload->>'attempt_id')=1 AS unique_id
  FROM task_events a LEFT JOIN task_events d ON d.task_id=a.task_id AND d.payload->>'attempt_id'=a.payload->>'attempt_id'
   AND d.event_type IN ('managed_delivery_deferred','managed_delivery_rejected','verified_merge_reconciled')
  WHERE a.task_id=$1 AND a.event_type='managed_delivery_recovery_attempt' AND a.payload->>'run_id'=$2 ORDER BY a.created_at`,
 [task.id,identity.run_id,review.wait_started_at,review.wait_ended_at]);
 if(rows.length!==limit||new Set(rows.map(row=>row.attempt.attempt_id)).size!==limit)fail();
 for(const [index,row] of rows.entries()) {
  const attempt_id=row.attempt.attempt_id;
  if(!z.uuid().safeParse(attempt_id).success||!row.ordered||!row.unique_id)fail();
  same(row.attempt,{...identity,attempt_id,deferred_count:index,retry:index>0});
  same(row.outcome,{attempt_id,code:'DIRECTOR_MACHINE_READ_FAILED'});
 }
 if(!rows.some(row=>row.attempt.attempt_id===review.attempt_id&&row.within_attempt))fail();
 return managedCandidateDigest(rows);
}

export async function checkMachineReview(db,task,receipt,review,limit,attempt,reserved) {
 const taskId=task.id,runId=task.payload.current_run_id,candidate=task.result.ship_candidate;
 const scope=task.payload.director_coding_scope;
 if(!machineReadReviewSchema.safeParse(review).success||scope?.status!=='frozen'||scope.map_node!=='F1'
  ||scope.resolver!=='director-cecelia-f1-v1'||receipt.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='exited'
  ||task.result.director_delivery||task.result.verified_merge_reconciliation)fail();
 for(const owner of [taskId,review.authority_id].sort()) {
  const gate=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[owner]);
  if(!gate.rows[0]?.acquired)fail();
 }
 if((await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[taskId])).rowCount)fail();
 const exit=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$2",[taskId,runId]);
 same(exit.rows,[{payload:receipt}]);
 if(!reserved&&(await db.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='director_machine_consumed'",[taskId])).rowCount)fail();
 const prior=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type IN
  ('managed_machine_read_reserved','managed_machine_read_failed','verified_merge_reconciled')`,[taskId]);
 same(prior.rows,reserved?[{payload:reserved}]:[]);
 const rows=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved'
  AND (payload->>'action_id'=$2 OR payload->>'run_id'=$3) FOR SHARE`,[taskId,review.action_id,runId]);
 if(rows.rowCount!==1)fail();
 const r=rows.rows[0].payload;
 const verified=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_verified'
  AND (payload->>'action_id'=$2 OR payload->>'run_id'=$3) FOR SHARE`,[taskId,review.action_id,runId]);
 if(verified.rowCount!==1)fail();
 const status=await readManagedPrMergeStatus(db,{taskId,runId});
 same(status,{status:'verified',action_id:review.action_id,merge_sha:review.merge_sha});
 if(r.claimed_by!==task.claimed_by||r.claim_epoch!==task.claimed_at||r.head_sha!==candidate.head_sha
   ||r.authority_actor!==review.approved_by||!['authority_id','authority_epoch','action_id','request_sha256','intent_sha256','intent_file_sha256'].every(k=>r[k]===review[k]))fail();
 const input=JSON.parse(r.request_json),report=JSON.parse(input.report),intent=JSON.parse(report.intent_json);
 if(intent.candidate_sha256!==managedCandidateDigest(candidate)||intent.branch!==task.payload.branch
  ||!['repo','pr_number','pr_url','head_sha'].every(k=>candidate[k]===intent[k]))fail();
 await lockResearchAuthority(db,input);
 const grant=await machineAuthority(db,task);
 if(!grant)fail();
 const {verifyMergedReview}=await import('./managed-pr-review.js');
 const permit=await verifyMergedReview(db,intent,report.independent_review,input);
 const failures_sha256=await verifyFailures(db,task,review,limit);
 const proof={attempt_id:attempt.attempt_id,schema_version:'managed-machine-read-reserved/v1',task_id:taskId,run_id:runId,
  claimed_by:task.claimed_by,claim_epoch:task.claimed_at,head_sha:candidate.head_sha,candidate_sha256:intent.candidate_sha256,
  grant,permit,failures_sha256,review};
 if(reserved)same(proof,reserved);
 return proof;
}

export async function confirmMachineRead(db,task,reservation,delivery) {
 const grant=reservation.grant;
 if(delivery?.mode!=='machine_consumer'||delivery.user_read!==false||delivery.channel!=='project_task'
  ||delivery.task_id!==task.id||delivery.project_id!==task.project_id||delivery.pr_number!==task.result.ship_candidate.pr_number
  ||delivery.decision_id!==grant.decision_id||delivery.request_hash!==grant.request_hash
  ||delivery.head_sha!==reservation.head_sha||delivery.merge_sha!==reservation.review.merge_sha
  ||!['brain_sha','director_sha'].every(k=>/^[a-f0-9]{40}$/.test(delivery[k]))||!/^[a-f0-9]{32}$/.test(delivery.invocation)
  ||!(Date.parse(delivery.delivered_at)<=Date.now())||!z.uuid().safeParse(delivery.receipt_id).success||!digest.safeParse(delivery.result_sha256).success
  ||!digest.safeParse(delivery.consumer_sha256).success||!pid.safeParse(delivery.consumer_pid).success
  ||!Number.isInteger(delivery.consumer_uid)||delivery.consumer_uid<1)fail();
 const rows=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='director_machine_consumed'",[task.id]);
 same(rows.rows,[{payload:delivery}]);
}

export async function confirmMachineReplay(db,task,receipt,review) {
 if(receipt.machine_review_sha256!==managedCandidateDigest(review)||receipt.merge_sha!==review.merge_sha)fail();
 const {rows}=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1 AND event_type IN
  ('managed_machine_read_reserved','managed_machine_read_failed','verified_merge_reconciled')`,[task.id]);
 const proof=rows.find(r=>r.event_type==='managed_machine_read_reserved')?.payload;
 if(rows.length!==2||proof?.attempt_id!==receipt.attempt_id||proof.task_id!==task.id
   ||proof.run_id!==receipt.managed_recovery.run_id||proof.head_sha!==receipt.head_sha
   ||proof.candidate_sha256!==managedCandidateDigest(task.result.ship_candidate))fail();
 same(proof.review,review);
 same(rows.find(r=>r.event_type==='verified_merge_reconciled')?.payload,receipt);
 await confirmMachineRead(db,task,proof,task.result.director_delivery);
}
