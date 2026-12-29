import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { managedCandidateDigest } from './managed-pr-candidate-write.js';
import { validatePrSnapshot } from './managed-workspace-pr-evidence.js';
import { hasWorkspaceResumeAuthority } from './managed-workspace-resume-authority.js';

const fail=()=>{throw Error('initial_observation_unconfirmed');};
export function initialObservation(task) {
 const c=task.result?.ship_candidate,p=task.payload,s=p?.director_coding_scope;
 if(p?.director_request!==true||s?.resolver!=='director-cecelia-f1-v1'||s.status!=='frozen'||s.map_node!=='F1'
   ||!task.project_id||p.repo!=='cecelia'||p.base_repo!=='perfectuser21/cecelia'
   ||task.result?.coding_pathway_selection?.actor!==task.claimed_by||task.result.ship_terminal!=null
   ||task.result.handoff!=null||task.result.pr_url!==c?.pr_url||!c||c.branch!==p.branch
   ||c.current_run_id!==p.current_run_id||c.actor!==task.claimed_by||c.task_id!==task.id
   ||c.schema_version!==1||c.stage!=='candidate'||c.repo!==p.base_repo||c.pr_state!=='OPEN'||c.merged!==false
   ||!Number.isSafeInteger(c.pr_number)||c.pr_number<1||c.pr_url!==`https://github.com/${c.repo}/pull/${c.pr_number}`
   ||!/^[a-f0-9]{40}$/.test(c.head_sha)||!isDeepStrictEqual(c.dod_evidence,{})
   ||!Array.isArray(c.evidence)||c.evidence.length!==1)return null;
 const evidence=c.evidence[0];
 const raw={task_id:task.id,run_id:p.current_run_id,actor:c.actor,repo:c.repo,branch:c.branch,
  pr_number:c.pr_number,pr_url:c.pr_url,head_sha:c.head_sha,base_sha:p.base_sha,pr_state:'OPEN'};
 if(evidence?.result!=='OBSERVED'||evidence.command!==`GET /api/brain/tasks/${task.id}/managed-pr-observation?run_id=${p.current_run_id}`
  ||evidence.sha256!==createHash('sha256').update(JSON.stringify(raw)).digest('hex'))return null;
 return {repo:c.repo,branch:c.branch,base:p.base_sha,scope:s};
}

export async function observationAttempt(db,task) {
 const {rows}=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1
   AND event_type IN ('managed_delivery_rejected','managed_delivery_recovery_attempt','managed_delivery_deferred',
   'verified_merge_reconciled','managed_workspace_resume_reserved','managed_pr_candidate_recorded','managed_resume_activated')`,[task.id]);
 if(!rows.length)return null;
 const a=rows.find(r=>r.event_type==='managed_delivery_recovery_attempt')?.payload;
 const r=rows.find(r=>r.event_type==='managed_delivery_rejected')?.payload;
 if(rows.length!==2||!a||!r||r.code!=='VERIFIED_MERGE_EVIDENCE_INVALID'||r.attempt_id!==a.attempt_id
   ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(a.attempt_id)||a.retry!==false
   ||a.run_id!==task.payload.current_run_id||a.head_sha!==task.result.ship_candidate.head_sha
   ||a.claimer!==task.claimed_by||a.claim_epoch!==(task.claim_epoch_text??task.claimed_at))fail();
 return a.attempt_id;
}

export async function verifyInitialExit(db,task,first,readRemote) {
 const input=initialObservation(task),c=task.result.ship_candidate;
 if(!input||!await hasWorkspaceResumeAuthority(db,task,[]))fail();
 const runs=await db.query("SELECT context FROM task_runs WHERE task_id=$1",[task.id]);
 if(runs.rowCount!==1||Object.hasOwn(runs.rows[0].context,'workspace_resume_reserved'))fail();
 const remote=validatePrSnapshot(await readRemote(input),task,{number:c.pr_number,head:c.head_sha});
 if(!isDeepStrictEqual(first,remote))fail();
 return {candidate:{...c,candidate_sha256:managedCandidateDigest(c)},initial:true,
   rejection:await observationAttempt(db,task)};
}

export async function verifyInitialArchive(db,task,report,updates) {
 const c=task.result.ship_candidate;
 if(!initialObservation(task)||report.workspace_inspection.head!==c.head_sha
  ||(updates[0]?.old_head??report.pr.head)!==c.head_sha)fail();
 const {rows}=await db.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_initial_pr_archived'",[task.id]);
 const archive=rows[0]?.payload;
 if(rows.length!==1||archive?.run_id!==c.current_run_id||archive.route_id!==task.payload.routing_receipt_id
  ||archive.claim_epoch!==task.claim_epoch_text||archive.candidate_sha256!==managedCandidateDigest(c)
  ||!isDeepStrictEqual(archive.candidate,c)||archive.rejection!==await observationAttempt(db,task))fail();
 return archive;
}

