import { isDeepStrictEqual } from 'node:util';
import { launchIdentity,identityFields } from './managed-coding-exit-identity.js';
import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { validatePrWorkspaceReport } from './managed-workspace-pr-evidence.js';
import { readPrUpdateProof } from './managed-pr-update-proof.js';
import { validateEmptyRestoreReport } from './managed-workspace-empty-report.js';
import { verifyWorkspaceResumeActivation } from './managed-workspace-resume-history.js';
const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
export async function readEmptyWorkspaceSource(db,task,input,report,release) {
 const {evidence:e,base}=validateEmptyRestoreReport(input,task,report);
 validatePrWorkspaceReport(input,task,base,release);
 const {rows:events}=await db.query(`SELECT payload,to_jsonb(ev)->>'created_at' AS created_at FROM task_events ev
  WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2`,[task.id,input.run_id]);
 if(events.length!==1)fail();const event=events[0],m=event.payload?.manifest;
 if(m?.schema_version!=='managed-workspace-resume/v2'||m.old_run_id!==e.source_run_id||m.new_run_id!==input.run_id
  ||m.task_id!==task.id||m.claimed_by!==input.claimer||m.pr?.number!==base.pr?.number
  ||(m.old_checkout_head??m.pr.head)!==base.workspace_inspection.head)fail();
 const {rows:runs}=await db.query(`SELECT r.run_id,r.status,r.started_at::text AS started_at,r.ended_at::text AS ended_at,r.error_message,r.context,r.result,
  ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')",{historical:true})} AS workspace_resume_inspect
  FROM task_runs r JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1 AND r.run_id=ANY($2::text[])`,[task.id,[m.old_run_id,input.run_id]]);
 if(runs.length!==2)fail();const source=runs.find(r=>r.run_id===m.old_run_id),latest=runs.find(r=>r.run_id===input.run_id);
 if(!source||!latest)fail();let sourceIdentity;
 for(const run of [source,latest]) {
  const receipt=run.result?.managed_coding_exit,identity=launchIdentity(task,run.run_id,run.context?.coding_launch,{allowWorkspaceInspect:run.workspace_resume_inspect===true});
  if(!identity||run.status!=='failed'||!run.ended_at||run.error_message!=='managed_coding_worker_exited'
   ||!receipt||receipt.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='exited'||receipt.retry_safe!==false
   ||!identityFields.every(k=>receipt[k]===identity[k])||receipt.claimed_by!==input.claimer
   ||!Number.isInteger(receipt.exit_code)||receipt.exit_code===0||receipt.exit_code!==run.result?.exit_code
   ||!(receipt.signal===null||/^SIG[A-Z0-9]{1,12}$/.test(receipt.signal??''))
   ||!Number.isFinite(Date.parse(receipt.observed_at))||Date.parse(receipt.observed_at)>Date.now()
   ||!isDeepStrictEqual(Object.keys(run.result).filter(k=>!['exit_code','managed_coding_exit','artifacts'].includes(k)),[])
   ||!isDeepStrictEqual(run.result.artifacts??[],[]))fail();
  const same=await db.query("SELECT $1::timestamptz=$2::timestamptz AS same",[receipt.claimed_at,input.claim_epoch]);if(same.rows[0]?.same!==true)fail();
  const reconciled=await db.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload=$2",[task.id,receipt]);if(reconciled.rowCount!==1)fail();
  if(run===source)sourceIdentity=identity;
 }
 const {rows:[count]}=await db.query(`SELECT count(*)::int AS n FROM task_runs r WHERE r.task_id=$1 AND
  (r.started_at,r.run_id)<=($2::timestamptz,$3::text)`,[task.id,source.started_at,source.run_id]);
 await verifyWorkspaceResumeActivation(db,task,{identity:sourceIdentity,receipt:source.result.managed_coding_exit,run:source,workspaceActivation:event},
  {run:latest,receipt:latest.result.managed_coding_exit},count.n);
 const anchor=m.pr_updates??[];let updates;
 if(base.pr.head===m.pr.head){if((anchor.at(-1)?.action_id??null)!==(base.pr_update_action_id??null))fail();updates=anchor;}
 else {updates=await readPrUpdateProof(db,input,task,base,{anchor:{head:m.pr.head,updates:anchor}});
  if(updates.length<=anchor.length||!isDeepStrictEqual(updates.slice(0,anchor.length),anchor)
   ||updates.slice(anchor.length).some(x=>x.old_run_id!==input.run_id)||updates[anchor.length].old_head!==m.pr.head)fail();}
 return {source_run_id:m.old_run_id,source_machine_id:sourceIdentity.machine_id,source_account_id:sourceIdentity.account_id,
  pr:m.pr,old_checkout_head:m.old_checkout_head??m.pr.head,pr_updates:updates,anchor_count:anchor.length,restore_failure_evidence:e};
}
