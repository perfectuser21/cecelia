import Module from 'node:module';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
import assert from 'node:assert/strict';
import {fixture} from './coding-poteto.fixture.js';
const git=(repo,...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8'}).trim();

// Runs the fixed launcher against a local Git transport and isolated Brain/GitHub protocol fixture.
export async function withLegacyRunnerIntent(consume,{selection,review=false,reviewReplay=false,rebind=null,expectNoIntent=false,jobOverrides={},claimOwner='brain-tick-7',claimEpoch='2026-12-27T00:00:00.000Z',scopeOverride,brainHandler,gitFixture,prepare,onStarted,onStop,timeoutMs=20000}={}) {
 let captured;
 await fixture(async ({requestFile,release,options,modelOutput,worktrees,job,getBinding,setBinding,setModelSelection,setWorkspaceResume,setWorkspaceShipping,getHostResult,setHostStop})=>{
  if(selection){
    setModelSelection(selection);
    setBinding({...getBinding(),...selection,director_request:true,director_request_options:{model:selection.model,...(selection.service_tier&&{service_tier:selection.service_tier})}});
  }
  const filename=join(dirname(fileURLToPath(import.meta.url)),'coding-poteto.cjs'),legacy=new Module(filename);legacy.filename=filename;legacy.paths=Module._nodeModulePaths(dirname(filename));
  const original=execFileSync('git',['show','ecbcd50c:packages/brain/scripts/fleet-worker/coding-poteto.cjs'],{encoding:'utf8'}),needle="PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: home";
  assert(original.includes(needle));legacy._compile(original.replace(needle,`PATH: ${JSON.stringify(options.fixtureHostBin+':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin')}, HOME: home`),filename);
  const oldRun=gitFixture?.oldRun??randomUUID(),base=getBinding().base_sha,scope=getBinding().director_coding_scope,oldRoot=join(worktrees,'registered-products','perfectuser21','cecelia',job.task_id,oldRun),old=join(oldRoot,'repository'),state=join(dirname(dirname(requestFile)),oldRun);
  fs.mkdirSync(oldRoot,{recursive:true});fs.mkdirSync(state,{recursive:true});execFileSync('/usr/bin/git',['clone','-q','--no-local',options.ceceliaTransport('https://github.com/perfectuser21/cecelia.git'),old]);
  git(old,'checkout','-qb',job.branch,gitFixture?.head??base);git(old,'remote','set-url','origin','https://github.com/perfectuser21/cecelia.git');const relative=scope.exact_paths[0];if(!gitFixture){fs.writeFileSync(join(old,relative),'PR fixture\n');git(old,'add','--',relative);execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',old,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','candidate']);}const head=git(old,'rev-parse','HEAD'),main=gitFixture?.main??git(old,'rev-parse','main');if(gitFixture){assert.equal(head,gitFixture.head);assert.equal(base,gitFixture.base);assert.equal(git(old,'status','--porcelain'),'');}
  fs.writeFileSync(join(state,'request.json'),JSON.stringify({...job,run_id:oldRun,...gitFixture?.oldJobOverrides}));fs.writeFileSync(join(state,'state.json'),'{"status":"exited"}');fs.writeFileSync(join(state,'submitted.json'),JSON.stringify({run_id:oldRun,supervisor_pid:2147483647}));
  const reservation={schema_version:'managed-workspace-resume/v2',task_id:job.task_id,old_run_id:oldRun,new_run_id:job.run_id,old_machine_id:job.machine_id,old_account_id:job.account_id,claimed_by:claimOwner,claim_epoch:claimEpoch,repo:job.repo,branch:job.branch,base_sha:base,scope,files:[],review_evidence:{workspace_clean:true},pr:{repo:job.repo,branch:job.branch,base,number:42,url:`https://github.com/${job.repo}/pull/42`,head,main,merge_base:git(old,'merge-base',main,head),files:[{path:relative,status:'modified'}]}};if(gitFixture?.reservation)Object.assign(reservation,gitFixture.reservation);setWorkspaceResume(reservation);
  const usage=join(release,'packages/brain/scripts/codex-bridge/managed-usage.sh'),text=fs.readFileSync(usage,'utf8'),transport="'--',`https://github.com/${m.repo}.git`";assert(text.includes(transport));fs.writeFileSync(usage,text.replace(transport,"'--',"+JSON.stringify(old)));
  git(release,'add','--','packages/brain/scripts/codex-bridge/managed-usage.sh');execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',release,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','offline transport']);setWorkspaceShipping({release_commit:git(release,'rev-parse','HEAD')});
  const runRoot=dirname(requestFile),context={job,head,main,base,claimEpoch,oldRun,old,scope,reservation,runRoot,requestFile,profileFile:options.profileFile};if(brainHandler&&!onStop)throw Error('external_brain_requires_stop_callback');if(prepare)await prepare(context);const pending=legacy.exports.launchPoteto(requestFile,options),deadline=Date.now()+timeoutMs;let name,launchError;pending.catch(error=>{launchError=error;});
  try {
   if(onStarted)await onStarted({...context,pending});
   while(Date.now()<deadline){if(launchError)throw launchError;name=fs.readdirSync(runRoot).find(x=>x.startsWith('.managed-pr-intent-'));if(name)break;await new Promise(r=>setTimeout(r,50));}
   if(!name&&expectNoIntent){captured=await consume({job,oldRun,runRoot,getHostResult});return;}
   if(!name){const log=join(runRoot,'runner.log');throw Error('legacy_runner_intent_not_produced: '+(fs.existsSync(log)?fs.readFileSync(log,'utf8').slice(-4000):'no runner log'));}
   const file=join(runRoot,name),bytes=fs.readFileSync(file),intent=JSON.parse(bytes),intentSha256=createHash('sha256').update(bytes).digest('hex');
   const brainUrl=JSON.parse(fs.readFileSync(options.profileFile,'utf8')).brain_url,response=await fetch(`${brainUrl}/api/brain/tasks/${job.task_id}`);if(!response.ok)throw Error('legacy_runner_task_unavailable');const taskSnapshot=await response.json();
   captured=await consume({bytes,intent,intentSha256,job,head,main,base,claimEpoch,oldRun,old,scope,reservation,taskSnapshot,runRoot,requestFile,getHostResult});
  } finally {if(onStop)await onStop();else setHostStop();const code=await pending;assert.equal(code,1);}
  const result=getHostResult(),log=fs.readFileSync(join(runRoot,'runner.log'),'utf8');assert(fs.existsSync(modelOutput));assert.equal(result.merged,false);assert.equal(result.calls,0);if(!brainHandler){if(review||rebind)assert(Object.keys(result.candidate.dod_evidence).length>0);else assert.deepEqual(result.candidate.dod_evidence,{});assert(log.includes('coding_delivery_unconfirmed'));}assert.equal(git(old,'rev-parse','HEAD'),head);
 },{scoped:true,hostShipping:true,hostReview:review,hostReviewReplay:reviewReplay,hostRebind:rebind,jobOverrides,claimOwner,scopeOverride,brainHandler,gitFixture});
 return captured;
}
