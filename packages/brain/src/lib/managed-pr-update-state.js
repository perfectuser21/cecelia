import { createHash } from 'node:crypto';
import { validateNoChangeInput } from './no-change-review.js';
import { validatePrWorkspaceReport } from './managed-workspace-pr-evidence.js';
import { validateEmptyRestoreReport } from './managed-workspace-empty-report.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
const fail=()=>{throw Object.assign(Error('MANAGED_PR_UPDATE_UNCONFIRMED'),{code:'MANAGED_PR_UPDATE_UNCONFIRMED'});};
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i, SHA=/^[a-f0-9]{40}$/, HASH=/^[a-f0-9]{64}$/;
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).sort().join(',')===[...keys].sort().join(',');
function validateReservation(r) {
 const fields=['action_id','request_sha256','request_json','task_id','old_run_id','claimed_by','claim_epoch','repo','branch','pr_number','old_head','observed_main'];
 if(!exact(r,[...fields,...(r?.retry_of_action_id===undefined?[]:['retry_of_action_id'])])
  ||![r.action_id,r.task_id,r.old_run_id].every(x=>typeof x==='string'&&UUID.test(x))
  ||(r.retry_of_action_id!==undefined&&(typeof r.retry_of_action_id!=='string'||!UUID.test(r.retry_of_action_id)))
  ||typeof r.claimed_by!=='string'||!r.claimed_by.trim()||typeof r.claim_epoch!=='string'||!Number.isFinite(Date.parse(r.claim_epoch))
  ||r.repo!=='perfectuser21/cecelia'||!isCanonicalTaskBranch(r.branch)
  ||!Number.isSafeInteger(r.pr_number)||r.pr_number<1||!SHA.test(r.old_head??'')||!SHA.test(r.observed_main??'')
  ||typeof r.request_json!=='string'||!HASH.test(r.request_sha256??'')
  ||createHash('sha256').update(r.request_json).digest('hex')!==r.request_sha256)fail();
 let input,report;try{input=JSON.parse(r.request_json);report=validateNoChangeInput(input);}catch{fail();}
 if(!report||typeof report!=='object'||Array.isArray(report))fail();
 const {expected_main,retry_of_action_id,...rawReport}=report;
 const syntheticTask={id:r.task_id,payload:{base_repo:r.repo,branch:r.branch,base_sha:rawReport.base_sha,director_coding_scope:rawReport.scope}};
 let prReport=rawReport;if(Object.hasOwn(rawReport,'restore_failure_evidence')){try{prReport=validateEmptyRestoreReport(input,syntheticTask,rawReport).base;}catch{fail();}}
 if(input.task_id!==r.task_id||input.run_id!==r.old_run_id||input.claimer!==r.claimed_by||input.claim_epoch!==r.claim_epoch
  ||expected_main!==r.observed_main||retry_of_action_id!==r.retry_of_action_id||prReport.pr?.number!==r.pr_number
  ||prReport.pr?.head!==r.old_head||prReport.repo!==r.repo||prReport.branch!==r.branch||!SHA.test(prReport.base_sha??'')
  ||!SHA.test(prReport.release?.commit??'')||![prReport.release?.runner_sha256,prReport.release?.coding_skill_sha256,prReport.release?.managed_usage_sha256].every(x=>HASH.test(x??'')))fail();
 try{validatePrWorkspaceReport(input,syntheticTask,prReport,prReport.release);}catch{fail();}
}
export async function readPrUpdateActionState(db,reservation,state={seen:new Set(),bytes:0}) {
 validateReservation(reservation);
 if(state.seen.has(reservation.action_id))fail();state.seen.add(reservation.action_id);
 state.bytes+=Buffer.byteLength(JSON.stringify(reservation));if(state.bytes>1024*1024)fail();
 if(reservation.retry_of_action_id!==undefined) {
  const {rows}=await db.query(`SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_update_reserved' AND payload->>'action_id'=$2`,[reservation.task_id,reservation.retry_of_action_id]);
  if(rows.length!==1)fail();const parent=rows[0].payload;
  if(parent.task_id!==reservation.task_id||parent.old_run_id!==reservation.old_run_id||parent.claimed_by!==reservation.claimed_by
   ||parent.repo!==reservation.repo||parent.branch!==reservation.branch||parent.pr_number!==reservation.pr_number||parent.old_head!==reservation.old_head)fail();
  const epoch=await db.query('SELECT $1::timestamptz=$2::timestamptz AS same',[parent.claim_epoch,reservation.claim_epoch]);if(epoch.rows[0]?.same!==true)fail();
  if((await readPrUpdateActionState(db,parent,state)).status!=='rejected')fail();
 }
 const {rows}=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1
  AND event_type IN ('managed_pr_update_verified','managed_pr_update_rejected') AND payload->>'action_id'=$2`,[reservation.task_id,reservation.action_id]);
 if(rows.length>1)fail();if(!rows.length)return {status:'pending',action_id:reservation.action_id};
 const event=rows[0],proof=event.payload;
 if(event.event_type==='managed_pr_update_verified') {
  if(!exact(proof,['schema_version','action_id','task_id','old_run_id','claimed_by','claim_epoch','repo','branch','pr_number','old_head','new_head','main'])
   ||proof.schema_version!=='managed-pr-update-verified/v1'||proof.action_id!==reservation.action_id||proof.task_id!==reservation.task_id
   ||proof.old_run_id!==reservation.old_run_id||proof.claimed_by!==reservation.claimed_by||proof.claim_epoch!==reservation.claim_epoch
   ||proof.repo!==reservation.repo||proof.branch!==reservation.branch||proof.pr_number!==reservation.pr_number||proof.old_head!==reservation.old_head
   ||!SHA.test(proof.new_head??'')||proof.new_head===proof.old_head||!SHA.test(proof.main??''))fail();
  return {status:'verified',proof};
 }
 if(!exact(proof,['schema_version','action_id','task_id','old_run_id','repo','pr_number','old_head','http_status'])
  ||proof.schema_version!=='managed-pr-update-rejected/v1'||proof.action_id!==reservation.action_id
  ||proof.task_id!==reservation.task_id||proof.old_run_id!==reservation.old_run_id||proof.repo!==reservation.repo
  ||proof.pr_number!==reservation.pr_number||proof.old_head!==reservation.old_head||![403,422].includes(proof.http_status))fail();
 return {status:'rejected',action_id:reservation.action_id,http_status:proof.http_status};
}
export function orderPrUpdateReservations(rows) {
 const map=new Map(),hashes=new Set();for(const row of rows){const r=row.payload;
  if(!r?.action_id||map.has(r.action_id)||!HASH.test(r.request_sha256??'')||hashes.has(r.request_sha256))fail();
  map.set(r.action_id,row);hashes.add(r.request_sha256);}
 if(!rows.length)return [];
 const roots=rows.filter(row=>row.payload.retry_of_action_id===undefined);if(roots.length!==1)fail();
 const ordered=[],seen=new Set();let row=roots[0];
 while(row){const id=row.payload.action_id;if(seen.has(id))fail();seen.add(id);ordered.push(row);
  const next=rows.filter(item=>item.payload.retry_of_action_id===id);if(next.length>1)fail();row=next[0];}
 if(ordered.length!==rows.length)fail();return ordered;
}
