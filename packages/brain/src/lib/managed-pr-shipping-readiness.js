import { isDeepStrictEqual } from 'node:util';
import { readManagedPrCandidateCapability } from './managed-pr-candidate-write.js';
import { createCodingCandidateHandler } from '../routes/coding-merge-gate.js';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { verifyActionsStatus } from './managed-pr-actions-proof.js';

const fail=()=>{throw Object.assign(Error('MANAGED_PR_SHIPPING_UNCONFIRMED'),{code:'MANAGED_PR_SHIPPING_UNCONFIRMED'});};
export async function readManagedPrCi(input,{tokenFn,fetchFn=globalThis.fetch}={}) {
 const {repo,head}=input;
 if((process.env.NODE_ENV==='test'||process.env.VITEST||process.env.NODE_TEST_CONTEXT)&&(!tokenFn||!fetchFn))fail();
 const resolve=tokenFn??(await import('../github-credentials.js')).resolveGitHubToken;
 const token=await resolve();if(!token||repo!=='perfectuser21/cecelia'||!/^[a-f0-9]{40}$/.test(head??''))fail();
 const read=async path=>{const r=await fetchFn(new URL(`https://api.github.com/repos/${repo}/${path}`),{redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:`Bearer ${token}`,accept:'application/vnd.github+json'}});if(!r.ok)fail();return r.json();};
 const [protection,runs,status]=await Promise.all([read('branches/main/protection/required_status_checks'),
  read(`commits/${head}/check-runs?filter=latest&per_page=100`),read(`commits/${head}/status?per_page=100`)]);
 if(protection?.strict!==true||!Array.isArray(protection.contexts)||!protection.contexts.length
  ||!protection.contexts.every(x=>typeof x==='string'&&x.length>0)||new Set(protection.contexts).size!==protection.contexts.length
  ||!Array.isArray(runs?.check_runs)||runs.total_count!==runs.check_runs.length||runs.total_count>100
  ||status?.sha!==head||!Array.isArray(status.statuses)||!Number.isSafeInteger(status.total_count)
  ||status.total_count!==status.statuses.length||status.total_count>100)fail();
 const requirements=protection.checks??[];
 if(!Array.isArray(requirements)||!requirements.every(row=>row&&protection.contexts.includes(row.context)
  &&(row.app_id===null||(Number.isSafeInteger(row.app_id)&&row.app_id>=-1))))fail();
 const contexts=[...protection.contexts].sort();
 for(const name of contexts){
  const requirementsForName=requirements.filter(x=>x?.context===name);
  if(requirementsForName.length>1)fail();
  const app=requirementsForName[0]?.app_id;
  const checks=runs.check_runs.filter(x=>x?.name===name&&(app==null||app===-1||x.app?.id===app));
  const statuses=status.statuses.filter(x=>x?.context===name);
  const check=checks.length===1&&checks[0].head_sha===head&&checks[0].status==='completed'&&checks[0].conclusion==='success';
  const legacy=(app==null||app===-1)&&statuses.length===1&&statuses[0].state==='success';
  if(name==='P-Stack original task') {
   if(app!==15368||statuses.length!==1||statuses[0].state!=='success'||(checks.length&&!check))fail();
   await verifyActionsStatus(read,input,statuses[0]);
  } else if(!check&&!legacy)fail();
 }
 return {strict:true,required_checks:contexts};
}

export async function readManagedPrShippingReadiness(pool,taskId,runId,options={}) {
 const capability=options.readCapability??readManagedPrCandidateCapability;
 const readCi=options.readCi??readManagedPrCi;
 const inspect=options.inspect??inspectManagedCodingRun;
 const first=await capability(pool,taskId,runId,options.reservationOptions);
 const c=first?.candidate;if(!c||c.merge_base_sha!==c.main_sha)fail();
 const r=await pool.query("SELECT context->'coding_launch' AS launch FROM task_runs WHERE task_id=$1 AND run_id=$2",[taskId,runId]);
 const launch=r.rows[0]?.launch;
 if(r.rowCount!==1||launch?.task_id!==taskId||launch.run_id!==runId||launch.repo!==c.repo||launch.branch!==c.branch||!launch.machine_id||!launch.account_id)fail();
 const receipt=await inspect({pool,task_id:taskId,run_id:runId,repo:c.repo,branch:c.branch,machine_id:launch.machine_id,account_id:launch.account_id});
 if(receipt?.schema_version!=='fleet-coding-inspect/v1'||receipt.status!=='running')fail();
 const handler=(options.handlerFactory??createCodingCandidateHandler)({pool,...options.gateOptions})(true);let decision;
 await handler({query:{repo:c.repo,pr:String(c.pr_number),head:c.head_sha,base:c.main_sha,task_id:taskId}},
  {set(){return this;},status(code){this.code=code;return this;},json(body){decision={status:this.code??200,body};return this;}});
 if(decision?.status!==200||decision.body?.verdict!=='pass'||decision.body.task_id!==taskId||decision.body.head!==c.head_sha)fail();
 const ci=await readCi({repo:c.repo,head:c.head_sha,pr_number:c.pr_number,branch:c.branch,pr_base_sha:c.pr_base_sha,main_sha:c.main_sha},options.ciOptions);
 const again=await capability(pool,taskId,runId,options.reservationOptions);
 const ciAgain=await readCi({repo:c.repo,head:c.head_sha,pr_number:c.pr_number,branch:c.branch,pr_base_sha:c.pr_base_sha,main_sha:c.main_sha},options.ciOptions);
 if(!isDeepStrictEqual(first,again)||!isDeepStrictEqual(ci,ciAgain))fail();
 const observedAt=Date.now();
 const lastReceipt=await inspect({pool,task_id:taskId,run_id:runId,repo:c.repo,branch:c.branch,machine_id:launch.machine_id,account_id:launch.account_id});
 if(lastReceipt?.schema_version!=='fleet-coding-inspect/v1'||lastReceipt.status!=='running'
  ||!isDeepStrictEqual(first,await capability(pool,taskId,runId,options.reservationOptions))||Date.now()-observedAt>10000)fail();
 const checked=Date.now();return {schema_version:'managed-pr-shipping-readiness/v1',task_id:taskId,run_id:runId,
  claimed_by:first.claimed_by,claim_epoch:first.claim_epoch,repo:c.repo,branch:c.branch,pr_number:c.pr_number,
  pr_url:c.pr_url,head_sha:c.head_sha,main_sha:c.main_sha,pr_base_sha:c.pr_base_sha,candidate_sha256:c.candidate_sha256,required_checks:ci.required_checks,
  checked_at:new Date(checked).toISOString(),expires_at:new Date(checked+15000).toISOString()};
}
