#!/usr/bin/env node
import {serveVerification} from './verification-channel.mjs';
// 固定可信Worker入口；任务只带身份和输入，不提供命令、凭据或执行目录。
import {prepareLeaseMonitor} from './resource-lease.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {prepareFoundationJob,validateAuthProfiles,previewNotionExecution} from './foundation-worker-bundle.mjs';
import {isMainModule} from './runtime-support.mjs';
import {digest} from '../../src/orchestrator/commander-decision.js';
const fail=reason=>{throw Error('foundation_worker_'+reason);};
const reasonCode=error=>/^[A-Za-z0-9_.-]{1,150}$/.test(error?.message??'')?error.message:'foundation_worker_failed';
const READY_REJECTIONS=new Set(['foundation_auth_mode_conflict','foundation_native_agent_required','foundation_deadline_exceeded','foundation_definition_changed','foundation_manifest_identity_conflict',
 'foundation_profile_invalid','foundation_playbook_invalid','foundation_profile_digest_mismatch','foundation_profile_paths_invalid','foundation_profile_unbound',
 'foundation_dependency_unbound','foundation_activity_binding_mismatch','foundation_activity_source_unfrozen',
 'foundation_workflow_identity_mismatch','foundation_runtime_revision_invalid','foundation_input_invalid','foundation_workflow_agent_binding_invalid']);
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function readWorkerConfig(filename,{preview=false}={}){
 if(!path.isAbsolute(filename))fail('config_invalid');
 const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);let config;
 try{
  const stat=fs.fstatSync(fd);if(!stat.isFile()||(stat.mode&0o077)!==0||stat.uid!==process.getuid()||stat.size>65536)fail('config_unprotected');
  config=JSON.parse(fs.readFileSync(fd,'utf8'));
 }finally{fs.closeSync(fd);}
 if(!config||config.schema_version!==1||Object.keys(config).some(k=>!['schema_version','brain_url','machine_id','bundle_root','state_root','codex_auth','codex_auth_profiles','codex_command','poll_ms','managed_resource_source','resource_lease_adapter','verification_source'].includes(k))
  ||typeof config.machine_id!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(config.machine_id))fail('config_invalid');
 let url;try{url=new URL(config.brain_url);}catch{fail('url_invalid');}
 if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))fail('url_invalid');
 for(const key of ['bundle_root','state_root']){
  if(typeof config[key]!=='string'||!path.isAbsolute(config[key]))fail('config_path_invalid');
  if(preview)continue;
  fs.mkdirSync(config[key],{recursive:true,mode:0o700});const stat=fs.lstatSync(config[key]);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o022)!==0)fail('config_directory_unprotected');
 }
 validateAuthProfiles(config.codex_auth_profiles);
 if(config.codex_command!==undefined&&(!path.isAbsolute(config.codex_command)||!fs.statSync(config.codex_command).isFile()))fail('config_codex_invalid');
 if(config.poll_ms!==undefined&&(!Number.isSafeInteger(config.poll_ms)||config.poll_ms<1000||config.poll_ms>60000))fail('config_poll_invalid');
 return config;
}
export function createFoundationRequest(config,{env=process.env,fetchFn=globalThis.fetch}={}){
 const token=env.CECELIA_INTERNAL_TOKEN;if(typeof token!=='string'||!token.trim())fail('internal_token_required');
 return async(route,body,{timeoutMs=30000,signal}={})=>{
  const timeout=AbortSignal.timeout(timeoutMs);
  const response=await fetchFn(new URL('/api/brain/workflow-foundation'+route,config.brain_url),{method:'POST',redirect:'error',
   signal:signal?AbortSignal.any([timeout,signal]):timeout,headers:{'Content-Type':'application/json','X-Internal-Token':token},body:JSON.stringify(body)});
  const bytes=await response.text();if(Buffer.byteLength(bytes)>8*1024*1024)fail('response_oversized');
  let data;try{data=JSON.parse(bytes);}catch{fail('response_invalid');}
  if(!response.ok){const code=typeof data?.error==='string'?data.error:data?.error?.code??data?.code;throw Object.assign(Error(typeof code==='string'&&/^[A-Za-z0-9_.-]{1,100}$/.test(code)?code:'foundation_worker_api_rejected'),{status:response.status});}
  return data;
 };
}
export function supervisorEnvironment(env,provider,tenantId){
 const childEnv={...env};
 delete childEnv.CECELIA_INTERNAL_TOKEN;
 // 只接受领取回执中的租户，禁止继承外层环境或业务输入指定的租户。
 delete childEnv.CECELIA_CAPABILITY_TENANT;
 if(tenantId)childEnv.CECELIA_CAPABILITY_TENANT=tenantId;
 delete childEnv.COMMANDER_AGENT_ROOT_SCOPE;
 delete childEnv.FOUNDATION_AGENT_ROOT_CONTROL_FD;
 if(provider==='openai_agents')delete childEnv.CODEX_HOME;
 else delete childEnv.OPENAI_AGENTS_API_KEY;
 return childEnv;
}
export async function launchFoundationSupervisor(prepared,{env=process.env,tenantId,agentRootControl,onActivityProgress}={}){
 if(env.DBOS_DURABLE_ENABLED!=='true'||!env.COMMANDER_DATABASE_URL)fail('database_configuration_required');
 // Brain内部令牌只供此调度客户端，API凭据只供API宿主。
 const childEnv=supervisorEnvironment(env,prepared.manifest.profile.commander?.provider,tenantId);
 if(agentRootControl)childEnv.COMMANDER_AGENT_ROOT_SCOPE=JSON.stringify(agentRootControl.scope);
 const log=fs.openSync(path.join(prepared.runDirectory,'worker-supervisor.log'),'a',0o600);
 try{
  return await new Promise((resolve,reject)=>{
   const entry=prepared.agentWorkflow?'./host.mjs':'./supervise.mjs';
   const stdio=['ignore',log,log];
   if(onActivityProgress||prepared.verification)stdio.push(agentRootControl?.fd??'ignore','ipc');
   else if(agentRootControl)stdio.push(agentRootControl.fd);
   const child=spawn(process.execPath,[fileURLToPath(new URL(entry,import.meta.url)),'--manifest',prepared.manifestPath,'--result',prepared.resultPath],{stdio,env:childEnv});
   if(prepared.verification)serveVerification(child,prepared.verification);
   if(onActivityProgress)child.on('message',message=>{
    if(message?.type==='foundation_activity_progress')onActivityProgress(message);
   });
   child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));
  });
 }finally{fs.closeSync(log);}
}
export async function runFoundationWorkerOnce(config,{request=createFoundationRequest(config),launch=launchFoundationSupervisor,taskId,agentRootFd}={}){
 if(taskId!==undefined&&!UUID.test(taskId))fail('task_id_invalid');
 const claim=await request('/claim',{auth_routing:true,machine_id:config.machine_id,...(taskId===undefined?{}:{task_id:taskId})});
 if(!claim||!Object.hasOwn(claim,'job'))fail('claim_invalid');if(claim.job===null)return {status:'idle'};
 const job=claim.job;let prepared,ready,monitor;
 const identity={machine_id:config.machine_id,run_id:job.run_id};
 const reconcile=async()=>{
  const result=await request(`/tasks/${job.task_id}/reconcile`,identity);
  if(!result||result.task_id!==job.task_id||result.run_id!==job.run_id||!['in_progress','completed','failed','blocked'].includes(result.status))fail('reconcile_identity_conflict');
  return result;
 };
 if(job.run&&job.execution_mode==='native-parent'){
  if(!UUID.test(job.task_id)||!UUID.test(job.run_id)||job.machine_id!==config.machine_id
    ||(taskId!==undefined&&taskId!==job.task_id)||job.run.task_id!==job.task_id||job.run.run_id!==job.run_id)fail('job_identity_invalid');
  const observed=await reconcile();
  if(observed.status!=='in_progress'||observed.agent_exited===true)return observed;
 }
 const failPreflight=async reason=>{
  const result=await request(`/tasks/${job.task_id}/preflight-failed`,{machine_id:config.machine_id,run_id:job.run_id,reason_code:reason});
  if(!result||result.task_id!==job.task_id||result.run_id!==job.run_id||!['failed','blocked'].includes(result.status))fail('preflight_receipt_invalid');
  return result;
 };
 try{
  const {loadVerificationSource}=await import('./verification-source.mjs');
  const host=await loadVerificationSource(config,job);
  if(host?.mode==='managed'&&(!Number.isSafeInteger(agentRootFd)||agentRootFd<3||!fs.fstatSync(agentRootFd).isSocket()))
   fail('verification_control_required');
  prepared=prepareFoundationJob(job,{...config,requireVerificationHost:true,...(host?{verification_host:host}:{})});
  if(prepared.verification&&(!prepared.agentWorkflow||prepared.manifest.profile.commander.provider!=='codex'))
   fail('verification_provider');
  monitor=prepareLeaseMonitor(config,prepared.manifest);
 }catch(error){
  return failPreflight(/^[a-z][a-z0-9_]{1,100}$/.test(error.message??'')?error.message:'foundation_worker_preflight_failed');
 }
 try{ready=await request(`/tasks/${job.task_id}/ready`,prepared.readyBody);}catch(error){
  // 仅明确的业务拒绝收账；服务端检查已有授权，决定未启动失败或运行未知blocked。
  if([400,409].includes(error.status)&&READY_REJECTIONS.has(error.message))return failPreflight(error.message);
  throw error;
 }
 if(!ready?.run||digest(ready.run)!==digest(prepared.manifest.run))fail('ready_identity_conflict');
 let progress=Promise.resolve();
 const seen=new Set(),keys=new Set(ready.run.contract.activities.map(activity=>activity.key));
 const progressController=new AbortController();
 const progressOptions={timeoutMs:3000,signal:progressController.signal};
 const onActivityProgress=({id,action})=>{
  const key=id+':'+action;
  if(!keys.has(id)||!['start','delivered','fail'].includes(action)||seen.has(key))return;
  seen.add(key);
  progress=progress.then(async()=>{
   const route=`/tasks/${job.task_id}/activity-progress`,body={...identity,id,action};
   while(!progressController.signal.aborted){
    let response;
    try{response=await request(route,body,progressOptions);}
    catch(error){
     if(error.status&&error.status<500&&![408,429].includes(error.status))throw error;
     await delay(750,undefined,{signal:progressController.signal});
     continue;
    }
    if(response?.task_id!==job.task_id||response.run_id!==job.run_id
      ||response.id!==id||response.action!==action||typeof response.replayed!=='boolean')fail('activity_progress_receipt_invalid');
    return;
   }
  }).catch(error=>{
   seen.delete(key);
   if(!progressController.signal.aborted)console.error(JSON.stringify({event:'foundation_activity_progress_rejected',error:reasonCode(error)}));
  });
 };
 const stopMonitor=monitor?.();
 let error;try{
  const scope={task_id:job.task_id,run_id:job.run_id,tenant_id:job.tenant_id,machine_id:config.machine_id};
  if(prepared.agentWorkflow)await launch(prepared,{onActivityProgress,...(job.tenant_id?{tenantId:job.tenant_id}:{}),
   ...(agentRootFd!==undefined&&job.tenant_id?{agentRootControl:{fd:agentRootFd,scope}}:{})});
  else await launch(prepared);
 }catch(e){error=e;}finally{await stopMonitor?.();}
 let closeProgress;
 try{await Promise.race([progress,new Promise(resolve=>{closeProgress=setTimeout(resolve,3500);})]);}
 finally{clearTimeout(closeProgress);progressController.abort();}
 const result=await reconcile();
 if(error&&result.status==='in_progress')throw error;
 return result;
}
export function inheritedAgentRootFd(env=process.env) {
 const value=env.FOUNDATION_AGENT_ROOT_CONTROL_FD;
 if(value===undefined)return undefined;
 const fd=Number(value);
 if(!/^\d+$/.test(value)||!Number.isSafeInteger(fd)||fd<3)fail('agent_root_control_invalid');
 try{if(!fs.fstatSync(fd).isSocket())fail('agent_root_control_invalid');}
 catch{fail('agent_root_control_invalid');}
 return fd;
}
async function main(){
 const args=process.argv.slice(2),mode=args.includes('--once')?'once':args.includes('--loop')?'loop':null;
 if(args[0]==='--config'&&args[2]==='--preview-mode'){
  if(args.length!==5)fail('usage');
  const config=readWorkerConfig(args[1],{preview:true});
  const route=previewNotionExecution(config,args[3],{select:{name:args[4]}});
  console.log(JSON.stringify(route));
  return;
 }
 if(!mode||args.includes('--once')&&args.includes('--loop'))fail('usage');
 let filename,taskId;
 for(let i=0;i<args.length;i++){
  if(args[i]==='--once'||args[i]==='--loop')continue;
  if(args[i]==='--config')filename=args[++i];else if(args[i]==='--task-id')taskId=args[++i];else fail('usage');
 }
 if(!filename)fail('usage');const config=readWorkerConfig(filename),request=createFoundationRequest(config);
 const agentRootFd=inheritedAgentRootFd();let stopped=false;
 process.once('SIGINT',()=>{stopped=true;});process.once('SIGTERM',()=>{stopped=true;});
 do{
  try{const result=await runFoundationWorkerOnce(config,{request,taskId,agentRootFd});console.log(JSON.stringify({status:result.status,task_id:result.task_id,run_id:result.run_id}));}
  catch(error){console.error(JSON.stringify({error:reasonCode(error)}));if(mode==='once'){process.exitCode=1;return;}}
  if(mode==='once'||stopped)return;await new Promise(resolve=>setTimeout(resolve,config.poll_ms??2000));
 }while(!stopped);
}
if(isMainModule(import.meta.url))main().catch(error=>{console.error(reasonCode(error));process.exitCode=1;});
