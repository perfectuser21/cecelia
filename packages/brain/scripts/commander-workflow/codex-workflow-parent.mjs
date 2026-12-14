import {prepareWorkflowRoles} from './workflow-agent-roles.mjs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {prepareCodexAuth, codexAuthEnvironment} from '../coding-workflow/lib/codex-auth.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const maxFileBytes = 1024 * 1024;
const maxLogBytes = 32 * maxFileBytes;

function requireCondition(condition, code) {
  if (!condition) throw Error(code);
}

function privateDir(directory) {
  requireCondition(typeof directory === 'string' && path.isAbsolute(directory), 'workflow_parent_directory_invalid');
  const info = fs.lstatSync(directory);
  requireCondition(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid()
    && (info.mode & 0o077) === 0, 'workflow_parent_directory_invalid');
  return fs.realpathSync(directory);
}

export function frozenFile(sourceDir, reference) {
  const file = reference?.path;
  requireCondition(typeof file === 'string' && file.length <= 500 && !/[\\\x00-\x1f]/.test(file)
    && file.split('/').every(part => part && part !== '.' && part !== '..')
    && sha256.test(reference.sha256), 'workflow_parent_skill_path');
  const source = path.join(sourceDir, file);
  requireCondition(fs.realpathSync(source) === source, 'workflow_parent_skill_path');
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    requireCondition(stat.isFile() && stat.size <= maxFileBytes, 'workflow_parent_skill_path');
    const bytes = fs.readFileSync(fd);
    requireCondition(bytes.length <= maxFileBytes && hash(bytes) === reference.sha256, 'workflow_parent_skill_drift');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

export function projectWorkflowAgentInput(input) {
  requireCondition(input && typeof input === 'object' && !Array.isArray(input), 'workflow_parent_input_invalid');
  const value = JSON.stringify(input, (key, item) => {
    // This input is projected by the trusted caller; never materialize credential fields for a model.
    requireCondition(!/^(?:__proto__|constructor|prototype|password|api[_-]?key|access[_-]?token|auth[_-]?token|secret|authorization|codex_auth|credentials)$/i.test(key),
      'workflow_parent_input_private');
    return item;
  });
  requireCondition(Buffer.byteLength(value) <= maxFileBytes, 'workflow_parent_input_invalid');
  return JSON.parse(value);
}

function stopGroup(child) {
  if(!child.pid)return;
  try{process.kill(-child.pid,'SIGKILL');}
  catch(error){if(error.code!=='ESRCH')throw error;}
}

function activityOutput(keys, report) {
  const decoder=new StringDecoder('utf8'), valid=new Set(keys);
  // Codex may prepend an elapsed-time probe. Match its command and stdout
  // together so a UI dump or unrelated program cannot supply a marker.
  const progressCommand=/^\/(?:bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(?:sh|bash|zsh) -l?c "(date \+%s(?:\n|; ))?printf 'FOUNDATION_ACTIVITY %s %s\\\\n' (start|delivered|fail) ([A-Za-z_][A-Za-z0-9_]*)"$/;
  let pending='';
  return chunk=>{
    const lines=(pending+decoder.write(chunk)).split('\n');
    pending=lines.pop();
    for(const line of lines){
      if(!line.includes('FOUNDATION_ACTIVITY '))continue;
      let event;
      try{event=JSON.parse(line);}catch{continue;}
      const item=event?.item;
      if(event?.type!=='item.completed'||item?.type!=='command_execution'||item.exit_code!==0
        ||typeof item.command!=='string'||typeof item.aggregated_output!=='string')continue;
      const match=progressCommand.exec(item.command);
      if(!match)continue;
      const [, timestamped, action, id]=match;
      if(!valid.has(id)||timestamped&&!/^\d{1,20}\n/.test(item.aggregated_output))continue;
      const output=timestamped?item.aggregated_output.replace(/^\d{1,20}\n/,''):item.aggregated_output;
      const marker=`FOUNDATION_ACTIVITY ${action} ${id}`;
      if(output===marker||output===marker+'\n')report({id,action});
    }
  };
}

function execute({spawnProcess,command,args,options,prompt,stdout,stderr,deadlineMs,signal,registerAgentRoot,onStdout}) {
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{...options,detached:true,stdio:['pipe','pipe','pipe']});
    let reason,logBytes=0,closed=false;
    function stop(code) {
      reason??=code;
      try{stopGroup(child);}
      catch{reason='workflow_parent_stop_unconfirmed';}
    }
    const output=(file,consume)=>chunk=>{
      if(reason)return;
      logBytes+=chunk.length;
      if(logBytes>maxLogBytes){stop('workflow_parent_log_limit');return;}
      try{fs.writeFileSync(file,chunk);consume?.(chunk);}
      catch{stop('workflow_parent_log_failed');}
    };
    child.stdout.on('data',output(stdout,onStdout));
    child.stderr.on('data',output(stderr));
    child.stdin.on('error',()=>stop('workflow_parent_input_delivery_failed'));
    child.once('error',()=>stop('workflow_parent_spawn_failed'));
    const abort=()=>stop('workflow_parent_aborted');
    const timer=setTimeout(()=>stop('workflow_parent_deadline'),Math.max(0,deadlineMs-Date.now()));
    signal?.addEventListener('abort',abort,{once:true});
    const registration=registerAgentRoot?new Promise((ready,rejectSpawn)=>{
      child.once('spawn',ready);
      child.once('error',rejectSpawn);
    }).then(async()=>{
      if(reason||closed)return;
      const revoke=await registerAgentRoot(child.pid);
      requireCondition(typeof revoke==='function','workflow_parent_registration_failed');
      return revoke;
    }):Promise.resolve();
    child.once('close',async(code,exitSignal)=>{
      closed=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      try{stopGroup(child);}
      catch{reason='workflow_parent_stop_unconfirmed';}
      const revoke=await registration.catch(()=>{reason??='workflow_parent_registration_failed';});
      try{await revoke?.();}
      catch{reason??='workflow_parent_revocation_failed';}
      if(reason||code!==0||exitSignal)reject(Error(reason??'workflow_parent_process_failed'));
      else resolve(code);
    });
    if(signal?.aborted)abort();
    registration.then(()=>{
      if(!reason&&!closed)child.stdin.end(prompt);
    },()=>stop('workflow_parent_registration_failed'));
  });
}

export async function runCodexWorkflowParent({
  codex,codexAuth,sourceDir,runDir,taskId,runId,workflowSkill,supportFiles=[],input,resources,deadlineMs,cleanupDeadlineMs,signal,registerAgentRoot,
  activityKeys=[],onActivityProgress,agentSelection,
},{spawnProcess=spawn}={}) {
  const now=Date.now(),stopDeadline=cleanupDeadlineMs??deadlineMs;
  requireCondition(uuid.test(taskId)&&uuid.test(runId)&&Number.isSafeInteger(deadlineMs)
    &&deadlineMs>now&&Number.isSafeInteger(stopDeadline)&&stopDeadline>=deadlineMs&&stopDeadline-now<=86400000
    &&Array.isArray(supportFiles)&&supportFiles.length<=200,'workflow_parent_request_invalid');
  requireCondition(!signal?.aborted,'workflow_parent_aborted');
  requireCondition(path.isAbsolute(codex?.command??'')&&sha256.test(codex.command_sha256??'')
    &&hash(fs.readFileSync(codex.command))===codex.command_sha256,'workflow_parent_command_drift');
  const auth=prepareCodexAuth(codexAuth);
  requireCondition(auth,'workflow_parent_auth_required');
  requireCondition(typeof sourceDir==='string'&&path.isAbsolute(sourceDir),'workflow_parent_directory_invalid');
  const root=privateDir(runDir),source=fs.realpathSync(sourceDir);
  const inputValue=projectWorkflowAgentInput(input);
  const projectedResources=resources===undefined?undefined:projectWorkflowAgentInput(resources);
  const references=[workflowSkill,...supportFiles];
  requireCondition(!references.some(ref=>ref?.path==='workflow-run-input.json')
    &&new Set(references.map(ref=>ref?.path)).size===references.length,'workflow_parent_skill_path');
  let size=0;
  const files=references.map(reference=>{
    const bytes=frozenFile(source,reference);
    size+=bytes.length;
    requireCondition(size<=8*maxFileBytes,'workflow_parent_skill_oversized');
    return {path:reference.path,bytes};
  });
  const directory=path.join(root,'workflow-agent');
  try{fs.mkdirSync(directory,{mode:0o700});}
  catch(error){if(error.code==='EEXIST')throw Error('workflow_parent_already_started');throw error;}
  const frozen=path.join(directory,'frozen'),workspace=path.join(directory,'workspace');
  for(const dir of [frozen,workspace])fs.mkdirSync(dir,{mode:0o700});
  for(const file of files){
    const target=path.join(frozen,file.path);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,file.bytes,{flag:'wx',mode:0o400});
  }
  const inputPath=path.join(frozen,'workflow-run-input.json');
  fs.writeFileSync(inputPath,JSON.stringify({task_id:taskId,run_id:runId,deadline_ms:deadlineMs,cleanup_deadline_ms:stopDeadline,input:inputValue,resources:projectedResources}),{flag:'wx',mode:0o400});
  const progress = typeof onActivityProgress==='function'&&activityKeys.length
    ? `\n冻结 Activity ID（依工作流顺序）：${activityKeys.join('、')}。主 Agent 在每项实际派给子 Agent 或亲自执行前，用独立终端工具调用 printf 'FOUNDATION_ACTIVITY %s %s\\n' start <ID>。收到该项交接后，把 start 换成 delivered；该项失败换成 fail。每次只输出这一行，随后继续按 Skill 执行。此命令只上报执行进度。\n`
    : '';
  const roles=prepareWorkflowRoles(directory,agentSelection,activityKeys);
  const prompt=`${roles.prompt}读取 Workflow Skill ${path.join(frozen,workflowSkill.path)} 和任务输入 ${inputPath}，按该 Skill 执行本次任务。业务动作遵守 deadline_ms，cleanup_deadline_ms 只供收尾。\n${progress}`;
  const transcriptPath=path.join(directory,'native.jsonl');
  let stdout,stderr;
  try{
    const env=codexAuthEnvironment(Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL','TERM']
      .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]])),auth.auth);
    const businessSocket=process.env.FOUNDATION_BUSINESS_SOCKET;
    if(registerAgentRoot&&businessSocket!==undefined){
      requireCondition(path.isAbsolute(businessSocket)&&!/[\x00-\x1f]/.test(businessSocket)
        &&Buffer.byteLength(businessSocket)<=103,'workflow_parent_business_socket_invalid');
      env.FOUNDATION_BUSINESS_SOCKET=businessSocket;
    }
    stdout=fs.openSync(transcriptPath,'wx',0o600);
    stderr=fs.openSync(path.join(directory,'stderr.log'),'wx',0o600);
    const exit_code=await execute({spawnProcess,command:codex.command,args:[...auth.args,...roles.args,'--enable','multi_agent_v2',
      'exec','--ephemeral','--skip-git-repo-check','--json','-'],
      options:{cwd:workspace,env},prompt,stdout,stderr,deadlineMs:stopDeadline,signal,registerAgentRoot,
      onStdout:progress?activityOutput(activityKeys,onActivityProgress):undefined});
    return {exit_code,transcript_path:transcriptPath};
  }finally{
    if(stderr!==undefined)fs.closeSync(stderr);
    if(stdout!==undefined)fs.closeSync(stdout);
  }
}
