import {initialObservation} from './managed-initial-observation.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {managedCandidateDigest,readManagedPrCandidateCapability} from './managed-pr-candidate-write.js';
import {readManagedWorkspaceResumeReservation} from './managed-workspace-resume-read.js';
import {validatePrSnapshot} from './managed-workspace-pr-evidence.js';

const fail=()=>{throw Error('registered_observation_unconfirmed');};
const same=(left,right)=>{if(!isDeepStrictEqual(left,right))fail();};

export function registeredObservation(task) {
 const c=task.result?.ship_candidate,p=task.payload,s=p?.director_coding_scope;
 if(!c||p?.director_request!==true||s?.resolver!=='director-cecelia-f1-v1'||s.status!=='frozen'||s.map_node!=='F1'
  ||!task.project_id||p.repo!=='cecelia'||p.base_repo!=='perfectuser21/cecelia'
  ||task.result.coding_pathway_selection?.actor!==task.claimed_by||task.result.ship_terminal!=null||task.result.handoff!=null
  ||(task.result.pr_url!=null&&task.result.pr_url!==c.pr_url)||c.branch!==p.branch
  ||c.current_run_id!==p.current_run_id||c.actor!==task.claimed_by||c.task_id!==task.id
  ||c.schema_version!==1||c.stage!=='candidate'||c.repo!==p.base_repo||c.pr_state!=='OPEN'||c.merged!==false
  ||!isDeepStrictEqual(c.dod_evidence,{})||!Array.isArray(c.evidence)||c.evidence.length!==1)return null;
 const item=c.evidence[0];
 if(item?.result!=='OBSERVED'||Object.keys(item).sort().join(',')!=='command,path,result,sha256'
   ||item.command!==`gh pr view ${c.pr_number} --repo ${c.repo} --json number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid`)return null;
 return {repo:c.repo,branch:c.branch,base:p.base_sha,scope:s};
}

function verifyArtifact(candidate,manifest) {
 const c=candidate,pr=manifest?.pr;
 if(!['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(manifest?.schema_version)
  ||manifest.new_run_id!==c.current_run_id||pr?.number!==c.pr_number||pr.url!==c.pr_url||pr.head!==c.head_sha
  ||pr.branch!==c.branch||pr.repo!==c.repo||!/^[a-f0-9]{40}$/.test(pr.main))fail();
 // 宿主以 jq -cS 写原件，保留末尾换行，基线取当次预约而非此刻主线。
 const raw={baseRefOid:pr.main,headRefName:c.branch,headRefOid:c.head_sha,isCrossRepository:false,number:c.pr_number,state:'OPEN',url:c.pr_url};
 const item=c.evidence[0];
 if(item.sha256!==createHash('sha256').update(JSON.stringify(raw)+'\n').digest('hex')
  ||typeof item.path!=='string'||!item.path.startsWith('/')||item.path.includes('/../')||/[\r\n\0]/.test(item.path)
  ||!item.path.includes('/'+c.task_id+'/'+c.current_run_id+'/.candidate-observation.')||!/\/\.candidate-observation\.[A-Za-z0-9]+\/pr\.json$/.test(item.path))fail();
}

export async function observationHistory(db,task,{exiting=false}={}) {
 const {rows}=await db.query(`SELECT event_type,payload FROM task_events WHERE task_id=$1 AND event_type IN
  ('managed_delivery_recovery_attempt','managed_delivery_rejected','managed_delivery_deferred','verified_merge_reconciled',
   'managed_workspace_resume_reserved','managed_initial_pr_archived','managed_pr_candidate_recorded',
   'managed_pr_review_authorized','managed_pr_review_consumed','managed_open_pr_exit_blocked')`,[task.id]);
 const list=type=>rows.filter(r=>r.event_type===type).map(r=>r.payload);
 const archives=list('managed_initial_pr_archived'),reservations=list('managed_workspace_resume_reserved');
 const attempts=list('managed_delivery_recovery_attempt'),refusals=list('managed_delivery_rejected');
 const epoch=task.claim_epoch_text??task.claim_epoch??task.claimed_at,run=task.payload.current_run_id;
 const archiveRuns=new Set(archives.map(a=>a.run_id));
 if(archiveRuns.size!==archives.length||list('managed_delivery_deferred').length||list('verified_merge_reconciled').length)fail();
 const seen=new Set();
 function verifyRun(c,rejection) {
  const id=c.current_run_id,digest=managedCandidateDigest(c);
  const incoming=reservations.filter(r=>r.manifest.new_run_id===id);
  const historical={...task,payload:{...task.payload,current_run_id:id},result:{...task.result,ship_candidate:c,pr_url:c.pr_url}};
  if(incoming.length) {
   if(!registeredObservation(historical))fail();
   if(incoming.length!==1||incoming[0].route_id!==task.payload.routing_receipt_id)fail();
   verifyArtifact(c,incoming[0].manifest);
   same(list('managed_pr_candidate_recorded').filter(r=>r.run_id===id&&r.candidate_sha256===digest),[{run_id:id,claim_epoch:epoch,candidate_sha256:digest}]);
  } else if(id===run||!initialObservation(historical))fail();
  if(list('managed_pr_review_authorized').some(e=>e.run_id===id)||list('managed_pr_review_consumed').some(e=>e.run_id===id))fail();
  if(rejection===null)return;
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(rejection)||seen.has(rejection))fail();
  seen.add(rejection);
  same(attempts.filter(e=>e.run_id===id),[{attempt_id:rejection,run_id:id,head_sha:c.head_sha,claimer:task.claimed_by,claim_epoch:epoch,retry:false,deferred_count:0}]);
  same(refusals.filter(e=>e.attempt_id===rejection),[{attempt_id:rejection,code:'VERIFIED_MERGE_EVIDENCE_INVALID'}]);
 }
 for(const a of archives) {
  const c=a.candidate;
  if(a.schema_version!=='managed-initial-pr-archive/v1'||a.task_id!==task.id||a.route_id!==task.payload.routing_receipt_id
   ||a.claimed_by!==task.claimed_by||a.claim_epoch!==epoch||a.run_id!==c.current_run_id||a.head_sha!==c.head_sha
   ||a.repo!==c.repo||a.branch!==c.branch||a.pr_url!==c.pr_url||a.pr_number!==c.pr_number||a.candidate_sha256!==managedCandidateDigest(c))fail();
  validatePrSnapshot(a.remote,task,{number:c.pr_number,head:c.head_sha});
  verifyRun(c,a.rejection);
  const links=reservations.filter(r=>r.manifest.old_run_id===a.run_id);
  if(a.run_id===run) {
   if(exiting||links.length)fail();
   same(c,task.result.ship_candidate);
  } else if(links.length!==1||links[0].initial_candidate_sha256!==a.candidate_sha256
   ||links[0].manifest.old_checkout_head!==a.head_sha||links[0].manifest.pr?.url!==a.pr_url)fail();
  const {candidate,remote,rejection,route_id,...event}=a;
  same(list('managed_open_pr_exit_blocked').filter(e=>e.run_id===a.run_id),[{...event,schema_version:'managed-open-pr-exit-blocked/v1'}]);
 }
 if(reservations.some(r=>Object.hasOwn(r,'initial_candidate_sha256')&&!archiveRuns.has(r.manifest.old_run_id)))fail();
 const rejection=attempts.find(a=>a.run_id===run)?.attempt_id;
 if(exiting)verifyRun(task.result.ship_candidate,rejection);
 if(attempts.length!==seen.size||refusals.length!==seen.size)fail();
 return exiting?rejection:archives.find(a=>a.run_id===run);
}

export async function verifyRegisteredExit(db,task,first,readRemote) {
 const input=registeredObservation(task),c=task.result.ship_candidate,run=c.current_run_id;
 const manifest=await readManagedWorkspaceResumeReservation(db,task.id,run);
 verifyArtifact(c,manifest);
 const capability=await readManagedPrCandidateCapability(db,task.id,run);
 if(capability?.candidate?.candidate_sha256!==managedCandidateDigest(c))fail();
 const current=validatePrSnapshot(await readRemote(input),task,{number:c.pr_number,head:c.head_sha});
 same(first,current);
 return {candidate:capability.candidate,rejection:await observationHistory(db,task,{exiting:true})};
}
