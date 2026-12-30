#!/usr/bin/env node
/** main固定快照的全部声明回归；独立于PR变更归属，不改变影响报告。 */
import {verifyPilotFoundationBindings} from './pilot-foundation-bindings.mjs';
import {fixedLocalGit,fixedLocalSourceOptions} from './fixed-local-git.mjs';
import {readFileSync,mkdirSync,writeFileSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {validateImplementationSnapshot} from '../../packages/brain/src/lib/implementation-ci-snapshot.js';
import {buildPilotReleasePlan,assertPilotReleaseReport} from '../../packages/brain/src/lib/pilot-release-verification.js';
import {isAuthoringReleaseSnapshot} from '../../packages/brain/src/workflow-authoring/ci-adapter.js';
import {prepareAuthoringReleaseProof} from '../../packages/brain/src/workflow-authoring/release-proof.js';
import {runRegisteredAssertions} from './implementation-gate.mjs';
import {createFixedGitReadSession,readFixedImplementationBinding} from '../../packages/brain/src/workflow-authoring/fixed-git-source.js';
import {CENTRAL_REPO} from '../../packages/brain/src/lib/central-workflow-bundle.js';
const fail=code=>{throw Object.assign(Error(code),{code});};
const sha=v=>createHash('sha256').update(v).digest('hex');
export async function runPilotReleaseVerification({repoRoot,snapshot,outputDir,event,ref,authoringSourceOptions}){
 mkdirSync(outputDir,{recursive:true});const save=(name,data)=>writeFileSync(join(outputDir,name),JSON.stringify(data,null,2)+'\n');
 try{
  if(!['push','workflow_dispatch'].includes(event)||ref!=='refs/heads/main')fail('PILOT_RELEASE_MAIN_REQUIRED');
  const s=validateImplementationSnapshot(snapshot);
  if(s.status!=='verified'||s.gaps?.length)fail('PILOT_RELEASE_SNAPSHOT_UNKNOWN');
  if(![['zenithjoy','perfectuser21/zenithjoy-workspace'],['zenithjoy',CENTRAL_REPO],['cecelia-kr','perfectuser21/cecelia']].some(([scope,repo])=>s.scope===scope&&s.repo===repo)&&!isAuthoringReleaseSnapshot(s))fail('PILOT_RELEASE_SCOPE_UNSUPPORTED');
  const git=(...args)=>fixedLocalGit(repoRoot,args,{encoding:'utf8'}).trim();
  if(git('rev-parse','HEAD')!==s.revision||git('rev-parse','refs/remotes/origin/main')!==s.revision||git('status','--porcelain=v1','--untracked-files=no'))fail('PILOT_RELEASE_SOURCE_MISMATCH');
  const sourceOptions=fixedLocalSourceOptions(repoRoot,s.repo,s.repo===CENTRAL_REPO
   ?{...authoringSourceOptions,gitSession:createFixedGitReadSession()}:authoringSourceOptions);
  const authoring=isAuthoringReleaseSnapshot(s)?{authoringSnapshot:s,authoringProof:await prepareAuthoringReleaseProof(s,sourceOptions)}:{};
  const report={...buildPilotReleasePlan({scope:s.scope,repo:s.repo,revision:s.revision,definitions:s.definitions,assertions:s.assertions,...authoring}),snapshot_sha256:s.snapshot_sha256};
  save('head.json',{snapshot:s});save('report.json',report);assertPilotReleaseReport(report);
  const foundation=authoring.authoringProof?new Set():await verifyPilotFoundationBindings(s,sourceOptions);
  // authoring的全部Activity/Step绑定已逐固定commit核验，不能拿HEAD字节替代旧实现。
  if(!authoring.authoringProof)for(const a of s.definitions.activities)for(const b of a.payload.implementation_bindings||[]){
   if(b.kind==='raw'&&b.status==='unresolved')continue;
   if(!['code','skill'].includes(b.kind)||b.status!=='verified'||b.repo!==s.repo||(b.revision!==s.revision&&!foundation.has(b))||typeof b.path!=='string'||b.path.startsWith('/')||b.path.split('/').some(p=>!p||p==='..'||p==='.')||b.path.includes('\\'))fail('PILOT_RELEASE_COMPONENT_UNKNOWN');
   const actual=await readFixedImplementationBinding(b,sourceOptions);
   if(b.digest!==`sha256:${sha(actual.bytes)}`)fail('PILOT_RELEASE_COMPONENT_CHANGED');
   if(actual.resolved_source){
    if(!['repo','path','revision'].every(key=>b.resolved_source?.[key]===actual.resolved_source[key])
      ||Object.keys(b.resolved_source).length!==3)fail('PILOT_RELEASE_COMPONENT_CHANGED');
   }else if(!foundation.has(b)&&!actual.bytes.equals(readFileSync(resolve(repoRoot,b.path))))fail('PILOT_RELEASE_COMPONENT_CHANGED');
  }
  const assertions=await runRegisteredAssertions({repoRoot,source:report.source,required_assertions:report.required_assertions});
  const receipt={schema_version:1,purpose:'release_verification',actor:'pilot_release_verification',scope:'declared_pilot_regressions',source:report.source,snapshot_sha256:s.snapshot_sha256,assertion_plan_sha256:report.assertion_plan_sha256,report_sha256:sha(JSON.stringify(report)),assertions,verdict:assertions.length===report.required_assertions.length&&assertions.every(a=>a.exit_code===0&&!a.error&&!a.signal)?'PASS':'FAIL',business_runtime_status:'not_evaluated',recorded_at:new Date().toISOString()};
  save('receipt.json',receipt);if(receipt.verdict!=='PASS')fail('PILOT_RELEASE_REGRESSION_FAILED');return {report,receipt};
 }catch(error){save('gap.json',{status:'unknown',stage:'pilot_release_verification',code:error.code||'PILOT_RELEASE_ERROR'});throw error;}
}
if(process.argv[1]&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))){
 try{const options={};for(let i=2;i<process.argv.length;i+=2){const key={'--repo-root':'repoRoot','--snapshot':'snapshotPath','--output-dir':'outputDir','--event':'event','--ref':'ref'}[process.argv[i]];if(!key||!process.argv[i+1]||options[key])fail('PILOT_RELEASE_ARGUMENT_INVALID');options[key]=process.argv[i+1];}
  if(Object.keys(options).length!==5)fail('PILOT_RELEASE_ARGUMENT_MISSING');const body=JSON.parse(readFileSync(options.snapshotPath,'utf8'));await runPilotReleaseVerification({...options,snapshot:body.snapshot||body});
 }catch(error){process.stderr.write(`${error.code||'PILOT_RELEASE_ERROR'}\n`);process.exitCode=1;}
}
