import {prepareVerificationHost} from './foundation-verification-host.mjs';
import {bindNotionExecution} from '../../src/workflow-foundation/notion-execution.js';
import {modeLines} from '../../src/workflow-foundation/notion-mode-projection.js';
import fs from 'node:fs';
import {selectWorkflowAgents,validateAgentSelection} from './workflow-agent-bindings.mjs';
import {projectManagedBinding} from './managed-resource-binding.mjs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {loadCommanderManifest} from './host.mjs';
import {normalizeCommanderRun,normalizeCommanderPlaybook,digest,canonical} from '../../src/orchestrator/commander-decision.js';
import {normalizeCodexAuth} from '../coding-workflow/lib/codex-auth.mjs';
import {resolveAgentWorkflowSkills,validateApiSkillPair} from '../../src/workflow-foundation/contracts.js';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HASH=/^[a-f0-9]{64}$/;
const REPO=/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const fail=reason=>{throw Error('foundation_worker_'+reason);};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export const installedBrainRoot=fileURLToPath(new URL('../../',import.meta.url));
export function safeRelative(value){
 if(typeof value!=='string'||!value||value.length>1000||value.includes('\0')||value.includes('\\')||path.isAbsolute(value)||value.split('/').some(x=>!x||x==='.'||x==='..'))fail('path_invalid');
 return value;
}
function within(root,relative,{directory=false}={}){
 safeRelative(relative);let resolved=root;
 for(const item of relative.split('/')){
  resolved=path.join(resolved,item);const stat=fs.lstatSync(resolved);
  if(stat.isSymbolicLink())fail('symlink_rejected');
 }
 const actual=fs.realpathSync(resolved);
 if(!actual.startsWith(root+path.sep)||(directory?!fs.statSync(actual).isDirectory():!fs.statSync(actual).isFile()))fail('path_escape');
 return actual;
}
function sourceBytes(root,relative){
 const filename=within(root,relative);const stat=fs.statSync(filename);
 if(stat.size>1024*1024)fail('source_oversized');
 const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try{return fs.readFileSync(fd);}finally{fs.closeSync(fd);}
}
function immutableFile(filename,bytes){
 const temporary=filename+'.'+randomUUID()+'.tmp';let fd;
 try{
  fd=fs.openSync(temporary,'wx',0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
  try{fs.linkSync(temporary,filename);}catch(error){if(error.code!=='EEXIST')throw error;}
  if(fs.lstatSync(filename).isSymbolicLink()||!fs.readFileSync(filename).equals(Buffer.from(bytes)))fail('immutable_conflict');
 }finally{if(fd!==undefined)fs.closeSync(fd);fs.rmSync(temporary,{force:true});}
}
function ensureDirectory(root,relative){
 safeRelative(relative);let current=root;
 for(const part of relative.split('/')){
  current=path.join(current,part);try{fs.mkdirSync(current,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
  const stat=fs.lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o022)!==0||stat.uid!==process.getuid())fail('state_directory_unprotected');
 }
 return current;
}
function rejectTemplateAuthority(value){
 if(!object(value)&&!Array.isArray(value))return;
 for(const [key,item] of Object.entries(value)){
  if(/^(verification_plan|agent_selection|managed_resource_assignment|cwd|runtimeRoot|codex_auth|codex_auth_profiles|resolved_auth_mode|codexHome|codexBin|codexBinSha256|env|environment|password|token|access_token|api_key|OPENAI_API_KEY|secret|credentials)$/i.test(key))fail('profile_authority_rejected');
  if(key==='command'&&!['@node','@codex'].includes(item))fail('profile_command_rejected');
  rejectTemplateAuthority(item);
 }
}
export function validateAuthProfiles(profiles){
 if(profiles===undefined)return;
 if(!object(profiles)||!Object.keys(profiles).length)fail('auth_profile_invalid');
 for(const [mode,profile] of Object.entries(profiles)){
  if(normalizeCodexAuth(profile)?.mode!==mode)fail('auth_profile_invalid');
 }
}
function localAuth(config,mode){
 if(mode===undefined)return normalizeCodexAuth(config.codex_auth);
 if(!['api-only','subscription'].includes(mode))fail('auth_profile_invalid');
 const profiles=config.codex_auth_profiles;
 validateAuthProfiles(profiles);
 const selected=profiles?.[mode]??(config.codex_auth?.mode===mode?config.codex_auth:undefined);
 if(!selected)fail('auth_profile_missing');
 return normalizeCodexAuth(selected);
}
// 只检查给定环境下选择的本机档案，不读取登录凭据，不表示账号可用或已经扣费。
export function previewNotionExecution(config,environment,modeProperty) {
 const {executionMode,resolvedAuthMode}=bindNotionExecution(modeProperty,environment);
 const selected=localAuth(config,resolvedAuthMode);
 const route={execution_mode:executionMode,resolved_auth_mode:selected.mode};
 return {...route,receipt:modeLines(route)[0]};
}
function injectLocalConfiguration(template,config,cwd,mode){
 const profile={...structuredClone(template),cwd,runtimeRoot:installedBrainRoot};
 if(profile.commander?.provider==='openai_agents'){
  if(mode!==undefined&&mode!=='api-only')fail('api_subscription_unsupported');
 }else{
  const auth=localAuth(config,mode);
  if(auth)profile.codex_auth=auth;
 }
 if(profile.commander?.provider==='codex'){
  if(!config.codex_command||!profile.codex_auth)fail('codex_configuration_required');
  profile.commander={...profile.commander,codexBin:config.codex_command,codexHome:profile.codex_auth.home,transcriptPath:path.join(cwd,'commander.jsonl')};
  if(profile.workflow_agent!==undefined){
   profile.commander.codexBin=fs.realpathSync(config.codex_command);
   profile.commander.codexBinSha256=hash(fs.readFileSync(profile.commander.codexBin));
  }
 }
 function commands(value){
  if(!object(value)&&!Array.isArray(value))return;
  for(const [key,item] of Object.entries(value)){
   if(key==='command'){
    if(item==='@codex'&&profile.commander?.provider==='openai_agents')fail('api_subscription_unsupported');
    const file=item==='@node'?process.execPath:config.codex_command;
    if(!file||!path.isAbsolute(file)||!fs.statSync(file).isFile())fail('toolchain_unavailable');
    value.command=fs.realpathSync(file);value.command_sha256=hash(fs.readFileSync(value.command));
   }else commands(item);
  }
 }
 commands(profile.skill_runtime);
 return profile;
}
function stageVerification(registry,checkImports,{runDirectory,components,ref,installed,host}){
 const directory=ensureDirectory(runDirectory,'verification');
 const files=Object.entries(registry.files);
 let size=0;
 for(const [file,sha] of files){
  safeRelative(file);
  // 共享核验由宿主锁定的独立清单提供，业务发布若也含同名组件必须一致。
  const matches=c=>c.repo===ref.repo&&c.revision===ref.revision&&c.path===file;
  const valid=c=>c.kind==='code'&&c.digest==='sha256:'+sha;
  const declared=components.filter(matches);
  const shared=host.mode==='managed'?host.sharedComponents:components;
  const pinned=Array.isArray(shared)?shared.filter(matches):[];
  if(!HASH.test(sha)||pinned.length!==1||!valid(pinned[0])||declared.length>1||!declared.every(valid))
   fail('verification_component');
  const bytes=sourceBytes(installed,file);
  size+=bytes.length;
  if(size>8*1024*1024||hash(bytes)!==sha)fail('verification_drift');
  checkImports(file,bytes,registry.files);
  if(path.dirname(file)!=='.')ensureDirectory(directory,path.dirname(file));
  immutableFile(path.join(directory,file),bytes);
 }
 immutableFile(path.join(directory,'registration.json'),JSON.stringify(registry));
 return {directory,recheck(){
  if(ensureDirectory(runDirectory,'verification')!==directory)fail('verification_directory');
  for(const [file,sha] of files)if(hash(sourceBytes(directory,file))!==sha)fail('verification_drift');
 }};
}
/** 安装包只提供冻结源码；每run独立工作目录，恢复绝不补写或覆盖已执行目录的源码。 */
export function prepareFoundationJob(job,config){
 if(!object(job)||job.machine_id!==config.machine_id)fail('machine_mismatch');
 if(!UUID.test(job.task_id??'')||!UUID.test(job.run_id??'')||!object(job.input)||job.input.run_tag!==job.run_id)fail('job_identity_invalid');
 canonical(job);
 const ref=job.runtime?.profile_ref;
 if(job.runtime?.kind!=='commander-foundation-v1'||!ref||!REPO.test(ref.repo)||!/^[a-f0-9]{40}$/.test(ref.revision)||!/^sha256:[a-f0-9]{64}$/.test(ref.digest))fail('profile_reference_invalid');
 safeRelative(ref.path);
 const release=job.release.payload,components=release?.components;
 if(!Array.isArray(components))fail('release_invalid');
 const declared=release.workflows?.find(w=>w.id===job.definition?.workflow_definition_version_id&&w.workflow_id===job.definition.workflow_id&&w.payload_sha256===job.definition.snapshot_sha256);
 if(!declared)fail('definition_mismatch');
 const workflowKey=declared.payload.contract?.key??declared.payload.key??declared.payload.contract?.workflow;
 if(job.release.target!==config.machine_id+'/'+workflowKey)fail('machine_mismatch');
 const root=fs.realpathSync(config.bundle_root),installed=within(root,ref.repo+'/'+ref.revision,{directory:true});
 const read=sourceBytes(installed,ref.path),profileDocument=read.toString('utf8');
 const component=(file,sha)=>components.some(c=>['code','skill'].includes(c.kind)&&c.repo===ref.repo&&c.revision===ref.revision&&c.path===file&&c.digest==='sha256:'+sha);
 if(hash(read)!==ref.digest.slice(7)||!component(ref.path,hash(read)))fail('profile_unpublished');
 let document;try{document=JSON.parse(profileDocument);canonical(document);}catch{fail('profile_json_invalid');}
 if(!object(document)||document.schema_version!==1||Object.keys(document).some(k=>!['schema_version','contract','playbook','profile'].includes(k))||!object(document.profile)||!object(document.profile.files))fail('profile_invalid');
 if(document.playbook!==undefined){try{document.playbook=normalizeCommanderPlaybook(document.playbook);}catch{fail('playbook_invalid');}}
 rejectTemplateAuthority(document.profile);
 const profile=document.profile,files=Object.entries(profile.files),native=profile.workflow_agent!==undefined;
 const pair=validateApiSkillPair(profile,document.contract,components,ref);
 const apiActivity=profile.commander?.provider==='openai_agents'&&!native&&profile.skill_runtime?.activity_provider==='openai_agents'
  &&profile.skill_runtime?.tool_isolation==='registered_only'&&object(profile.skill_runtime?.host_tools);
 if(profile.commander?.provider==='openai_agents' && job.managed_binding!==undefined)fail('api_managed_resource_unsupported');
 if(files.length<1||files.length>200||!['adapter','codex','openai_agents'].includes(profile.commander?.provider)
   ||!native&&!pair&&!profile.files[profile.adapter]||profile.commander?.provider==='openai_agents'&&!native&&!apiActivity)fail('profile_invalid');
 if(!Array.isArray(document.contract?.activities)||!native&&document.contract.activities.some(a=>!profile.files[a.runtime?.entry]))fail('activity_unfrozen');
 const keys=document.contract.activities.map(a=>a.key),expected=declared.payload.activities?.map(a=>a.slot_key);
 if(digest(keys)!==digest(expected)||![declared.payload.contract?.key,declared.payload.contract?.workflow,declared.payload.key].includes(document.contract.workflow))fail('contract_mismatch');
 let size=read.length;const verified=new Map();
 for(const [file,sha] of files){
  safeRelative(file);if(!HASH.test(sha)||!component(file,sha))fail('component_unpublished');
  const bytes=sourceBytes(installed,file);size+=bytes.length;
  if(size>8*1024*1024)fail('source_oversized');if(hash(bytes)!==sha)fail('source_drift');verified.set(file,bytes);
 }
 const agentWorkflow=resolveAgentWorkflowSkills(profile,components,ref,document.playbook);
 if(job.resolved_auth_mode!==undefined&&!agentWorkflow&&!pair)throw Error('foundation_native_agent_required');
 if((agentWorkflow||pair)&&['agent_selection','codex_auth','codex_auth_profiles','resolved_auth_mode','execution_mode'].some(k=>Object.hasOwn(job.input,k)))fail('input_authority_rejected');
 const stateRoot=fs.realpathSync(config.state_root),runDirectory=ensureDirectory(stateRoot,job.run_id),cwd=ensureDirectory(runDirectory,'bundle');
 const manifestPath=path.join(runDirectory,'manifest.json'),existing=fs.existsSync(manifestPath);
 for(const [file,bytes] of verified){
  const name=path.join(cwd,file);if(path.dirname(file)!=='.')ensureDirectory(cwd,path.dirname(file));
  if(existing&&!fs.existsSync(name))fail('workspace_source_missing');
  if(fs.existsSync(name)){if(fs.lstatSync(name).isSymbolicLink()||hash(sourceBytes(cwd,file))!==hash(bytes))fail('workspace_source_drift');}
  else immutableFile(name,bytes);
 }
 const baseRun={schema_version:1,task_id:job.task_id,run_id:job.run_id,contract:document.contract,input:job.input,deadline_ms:job.deadline_ms,commander_timeout_ms:job.runtime.commander_timeout_ms??60000,
  ...(document.playbook===undefined?{}:{playbook:document.playbook}),
  ...(job.cleanup_deadline_ms===undefined?{}:{cleanup_deadline_ms:job.cleanup_deadline_ms})};
 const manifest={run:baseRun,profile:injectLocalConfiguration(profile,config,cwd,job.resolved_auth_mode)};
 if(agentWorkflow){
  manifest.profile.workflow_agent.support_files=agentWorkflow.supportFiles.map(file=>file.path);
 }
 if(agentWorkflow && profile.commander.provider==='codex'){
  // 首次准备时读取本机档案。恢复时仅使用原清单，包含未使用档案的旧单。
  if(existing && fs.lstatSync(manifestPath).isSymbolicLink())fail('symlink_rejected');
  const selected=existing?JSON.parse(fs.readFileSync(manifestPath,'utf8')).profile.agent_selection
   :selectWorkflowAgents(manifest.profile.codex_auth.home,document.contract.workflow,keys);
  if(selected!==undefined){
   if(validateAgentSelection(selected,keys).workflow!==document.contract.workflow)fail('agent_workflow_mismatch');
   manifest.profile.agent_selection=selected;
  }
 }
 if(agentWorkflow && profile.workflow_agent.resource_provider===undefined && job.managed_binding!==undefined){
  manifest.profile.managed_resource_assignment=projectManagedBinding(job,config);
 }
 const verification=config.verification_host===undefined?undefined:prepareVerificationHost({
  host:config.verification_host,verified,workflow:workflowKey,keys,job,
  stage:(registry,checkImports)=>stageVerification(registry,checkImports,{runDirectory,components,ref,installed,host:config.verification_host})
 });
 if(verification)manifest.profile.verification_plan={instances:verification.instances,binding_sha256:verification.binding_sha256,
  ...(verification.mode==='managed'?{mode:'managed'}:{}),
  ...(verification.read_keys?.length?{read_keys:verification.read_keys}:{})};
 if(!verification&&config.requireVerificationHost){
  for(const [file,bytes] of verified){
   if(path.basename(file)==='activity-methods.json'&&Object.hasOwn(JSON.parse(bytes.toString('utf8')),'verification'))
    fail('verification_configuration');
  }
 }
 const candidate=path.join(runDirectory,randomUUID()+'.preflight.json');
 try{
  fs.writeFileSync(candidate,JSON.stringify(manifest),{flag:'wx',mode:0o600});
  const loaded=loadCommanderManifest(candidate);manifest.run=normalizeCommanderRun(loaded.run);
 }finally{fs.rmSync(candidate,{force:true});}
 immutableFile(manifestPath,JSON.stringify(manifest));
 return {...(verification?{verification}:{}),manifest,manifestPath,resultPath:path.join(runDirectory,'result.json'),runDirectory,profileDocument,agentWorkflow,
  readyBody:{...(job.resolved_auth_mode===undefined?{}:{resolved_auth_mode:profile.commander.provider==='openai_agents'?'api-only':manifest.profile.codex_auth.mode}),machine_id:config.machine_id,run_id:job.run_id,profile_document:profileDocument,runtime_revision:manifest.run.runtime_revision,definition_sha256:manifest.run.definition_sha256}};
}
