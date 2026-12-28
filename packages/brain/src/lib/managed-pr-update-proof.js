import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateNoChangeInput } from './no-change-review.js';
import { validatePrWorkspaceReport } from './managed-workspace-pr-evidence.js';
import { readPrUpdateActionState } from './managed-pr-update-state.js';
import { validateEmptyRestoreReport } from './managed-workspace-empty-report.js';
const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
export async function readPrUpdateProof(db,input,task,report,{anchor=null}={}) {
 if(report.old_checkout_head===undefined) return [];
 return walk(db,input,task,report,{seen:new Set(),bytes:0,anchor});
}
async function walk(db,input,task,report,state) {
 if(state.seen.has(report.pr_update_action_id))fail();state.seen.add(report.pr_update_action_id);
 const {rows}=await db.query(`SELECT r.payload reservation,v.payload proof,
  (r.payload->>'claim_epoch')::timestamptz=$3::timestamptz AS same_epoch
  FROM task_events r JOIN task_events v ON v.task_id=r.task_id AND v.event_type='managed_pr_update_verified'
   AND v.payload->>'action_id'=r.payload->>'action_id'
  WHERE r.task_id=$1 AND r.event_type='managed_pr_update_reserved' AND r.payload->>'action_id'=$2`,
 [task.id,report.pr_update_action_id,input.claim_epoch]);
 if(rows.length!==1||rows[0].same_epoch!==true)fail();
 const {reservation:r,proof:p}=rows[0];
 const verified=await readPrUpdateActionState(db,r);if(verified.status!=='verified'||!isDeepStrictEqual(verified.proof,p))fail();
 state.bytes+=Buffer.byteLength(JSON.stringify(p))+1;
 if(state.bytes>1024*1024)fail();let action,original;
 try {action=JSON.parse(r.request_json);original=validateNoChangeInput(action);}catch{fail();}
 const {expected_main,retry_of_action_id,...rawOriginal}=original;
 let prOriginal=rawOriginal;if(Object.hasOwn(rawOriginal,'restore_failure_evidence'))prOriginal=validateEmptyRestoreReport(action,task,rawOriginal).base;
 if(createHash('sha256').update(JSON.stringify(action)).digest('hex')!==r.request_sha256
   ||action.task_id!==input.task_id||action.run_id!==input.run_id||action.claimer!==input.claimer
   ||action.claim_epoch!==r.claim_epoch||expected_main!==r.observed_main||retry_of_action_id!==r.retry_of_action_id
   ||r.task_id!==input.task_id||r.old_run_id!==input.run_id||r.claimed_by!==input.claimer
   ||r.repo!==task.payload.base_repo||r.branch!==task.payload.branch||r.pr_number!==report.pr.number
   ||prOriginal.pr?.number!==r.pr_number||prOriginal.pr?.head!==r.old_head
   ||(prOriginal.old_checkout_head??prOriginal.pr?.head)!==report.old_checkout_head
   ||p.schema_version!=='managed-pr-update-verified/v1'||p.action_id!==r.action_id||p.task_id!==r.task_id
   ||p.old_run_id!==r.old_run_id||p.claimed_by!==r.claimed_by||p.claim_epoch!==r.claim_epoch
   ||p.repo!==r.repo||p.branch!==r.branch||p.pr_number!==r.pr_number||p.old_head!==r.old_head
   ||p.new_head!==report.pr.head||!isDeepStrictEqual(Object.keys(p).sort(),['schema_version','action_id','task_id','old_run_id','claimed_by','claim_epoch','repo','branch','pr_number','old_head','new_head','main'].sort()))fail();
 validatePrWorkspaceReport({...action,report:JSON.stringify(prOriginal)},task,prOriginal,prOriginal.release);
 let previous;
 if(state.anchor&&prOriginal.pr?.head===state.anchor.head) {
  if((prOriginal.pr_update_action_id??null)!==(state.anchor.updates.at(-1)?.action_id??null))fail();
  previous=state.anchor.updates;
 }else previous=prOriginal.old_checkout_head===undefined?[]:await walk(db,action,task,prOriginal,state);
 if(previous.length&&previous.at(-1).new_head!==p.old_head)fail();
 return [...previous,p];
}
