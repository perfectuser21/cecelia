import { isDeepStrictEqual } from 'node:util';
import { readManagedWorkspaceResumeReservation } from './managed-workspace-resume-read.js';
import { readManagedPrResumeGithub } from './managed-pr-resume-github.js';
import { createCodingCandidateHandler } from '../routes/coding-merge-gate.js';

const fail=()=>{throw Object.assign(Error('MANAGED_PR_CANDIDATE_UNCONFIRMED'),{code:'MANAGED_PR_CANDIDATE_UNCONFIRMED'});};
export async function readManagedPrCandidate(pool,taskId,runId,options={}) {
 const readReservation=options.readReservation??readManagedWorkspaceResumeReservation;
 const readRemote=options.readRemote??readManagedPrResumeGithub;
 const reservation=await readReservation(pool,taskId,runId,options.reservationOptions);
 if(!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(reservation?.schema_version))fail();
 const identity={repo:reservation.repo,branch:reservation.branch,base:reservation.base_sha,scope:reservation.scope};
 const remote=await readRemote(identity);
 if(remote.number!==reservation.pr.number||remote.repo!==reservation.repo||remote.branch!==reservation.branch
   ||remote.url!==reservation.pr.url)fail();
 const rows=await pool.query('SELECT id,claimed_by,claimed_at::text AS claim_epoch,claimed_at=$2::timestamptz AS epoch_matches,payload,result FROM tasks WHERE id=$1',[taskId,reservation.claim_epoch]);
 const task=rows.rows[0],candidate=task?.result?.ship_candidate;
 if(rows.rows.length!==1||task.claimed_by!==reservation.claimed_by||task.epoch_matches!==true
   ||task.payload?.current_run_id!==runId||candidate?.task_id!==taskId||candidate.actor!==reservation.claimed_by
   ||candidate.current_run_id!==runId||candidate.repo!==remote.repo||candidate.pr_number!==remote.number
   ||candidate.pr_url!==remote.url||candidate.head_sha!==remote.head)fail();
 const handler=createCodingCandidateHandler({pool,...options.gateOptions})(false);
 let decision;
 await handler({query:{repo:remote.repo,pr:String(remote.number),head:remote.head,base:remote.main,task_id:taskId}},
  {set(){return this;},status(status){this.code=status;return this;},json(body){decision={status:this.code??200,body};return this;}});
 if(decision?.status!==200||decision.body?.verdict!=='pass'||decision.body.task_id!==taskId
   ||decision.body.head!==remote.head||(decision.body.base??decision.body.independent?.base)!==remote.main)fail();
 const [again,latest,current]=await Promise.all([readReservation(pool,taskId,runId,options.reservationOptions),readRemote(identity),
  pool.query('SELECT id,claimed_by,claimed_at::text AS claim_epoch,claimed_at=$2::timestamptz AS epoch_matches,payload,result FROM tasks WHERE id=$1',[taskId,reservation.claim_epoch])]);
 if(!isDeepStrictEqual(again,reservation)||!isDeepStrictEqual(latest,remote)||current.rows.length!==1
   ||!isDeepStrictEqual(current.rows[0],task))fail();
 return {schema_version:'managed-workspace-resume-candidate/v1',verdict:'pass',task_id:taskId,run_id:runId,
  claimed_by:reservation.claimed_by,claim_epoch:reservation.claim_epoch,repo:remote.repo,branch:remote.branch,
  pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,main_sha:remote.main};
}
