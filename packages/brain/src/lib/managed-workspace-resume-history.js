import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateNoChangeInput } from './no-change-review.js';
import { validateWorkspaceReport } from './managed-workspace-resume-evidence.js';
import { validatePrWorkspaceReport, validatePrSnapshot } from './managed-workspace-pr-evidence.js';
import { readPrUpdateProof } from './managed-pr-update-proof.js';
import { readEmptyWorkspaceSource } from './managed-workspace-empty-source.js';
const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
const hash=value=>createHash('sha256').update(value).digest('hex');
const digest=value=>/^[a-f0-9]{64}$/.test(value??'');
export async function verifyWorkspaceResumeActivation(db,task,entry,next,historyCount) {
 const {identity,receipt,run,workspaceActivation}=entry, e=workspaceActivation?.payload,m=e?.manifest, review=m?.review_evidence;
 if(!e||!m||!next||typeof e.request_json!=='string'||!digest(e.request_sha256)||hash(e.request_json)!==e.request_sha256)fail();
 let input,report;try{input=JSON.parse(e.request_json);report=validateNoChangeInput(input);}catch{fail();}
 if(input.task_id!==task.id||input.run_id!==identity.run_id||input.claimer!==receipt.claimed_by
   ||input.claim_epoch!==m.claim_epoch||input.authority_id!==e.authority_id||input.authority_claimer!==e.authority_actor
   ||input.authority_epoch!==e.authority_epoch||input.report!==e.report
   ||!['managed-workspace-resume/v1','managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(m.schema_version)||m.task_id!==task.id||m.old_run_id!==identity.run_id
   ||m.new_run_id!==next.run.run_id||m.claimed_by!==receipt.claimed_by||m.claimed_by!==next.receipt.claimed_by
   ||m.old_machine_id!==identity.machine_id||m.old_account_id!==identity.account_id
   ||m.repo!==identity.repo||m.repo!==task.payload.base_repo||m.branch!==identity.branch||m.branch!==task.payload.branch
   ||m.base_sha!==task.payload.base_sha||!isDeepStrictEqual(m.scope,task.payload.director_coding_scope)
   ||e.route_id!==task.payload.routing_receipt_id||e.selection_sha256!==hash(JSON.stringify(task.result?.coding_pathway_selection))
   ||!isDeepStrictEqual(m.files,report.files)||e.evidence_sha256!==report.workspace_inspection?.evidence_sha256
   ||!isDeepStrictEqual(e.operator_verified_inventory,report.operator_verified_inventory)
   ||review?.schema_version!=='managed-workspace-review-evidence/v1'||review.base_sha!==m.base_sha
   ||review.history_run_count!==historyCount||review.latest_exit_code!==receipt.exit_code
   ||review.workspace_clean!==report.workspace_inspection?.clean||review.evidence_sha256!==e.evidence_sha256
   ||!isDeepStrictEqual(review.operator_verified_inventory,e.operator_verified_inventory)
   ||!/^[a-f0-9]{40}$/.test(report.release?.commit??'')
   ||![report.release?.runner_sha256,report.release?.coding_skill_sha256,report.release?.managed_usage_sha256].every(digest))fail();
 if(['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(m.schema_version)) {
  let update;if(m.schema_version==='managed-workspace-resume/v3'){const source=await readEmptyWorkspaceSource(db,task,input,report,report.release);
   if(source.source_run_id!==m.source_run_id||source.source_machine_id!==m.source_machine_id||source.source_account_id!==m.source_account_id||source.pr.main!==m.source_main
    ||!isDeepStrictEqual(source.restore_failure_evidence,m.restore_failure_evidence))fail();update=source.pr_updates;
  }else{validatePrWorkspaceReport(input,task,report,report.release);update=await readPrUpdateProof(db,input,task,report);}
  validatePrSnapshot(m.pr,task,report.pr);
  if(!isDeepStrictEqual(e.remote,m.pr)||(m.old_checkout_head??m.pr.head)!==report.workspace_inspection.head
   ||(update.length?(!isDeepStrictEqual(m.pr_updates,update)||(m.schema_version!=='managed-workspace-resume/v3'&&update.at(-1).main!==m.pr.main)):(m.pr_updates!==undefined&&!isDeepStrictEqual(m.pr_updates,[])||m.old_checkout_head!==undefined&&m.old_checkout_head!==m.pr.head)))fail();
 } else validateWorkspaceReport(input,task,report,report.release);
 if(!workspaceActivation.created_at)fail();
 const timing=await db.query(`SELECT $1::timestamptz=$2::timestamptz AND $1::timestamptz=$3::timestamptz
   AND $4::timestamptz <= $5::timestamptz AND $5::timestamptz <= $6::timestamptz AS valid`,
 [m.claim_epoch,receipt.claimed_at,next.receipt.claimed_at,run.ended_at,workspaceActivation.created_at,next.run.started_at]);
 if(timing.rows[0]?.valid!==true)fail();
}
