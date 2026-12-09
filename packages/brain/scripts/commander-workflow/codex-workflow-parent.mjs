import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

function frozenFile(sourceDir, reference) {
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

function launchArgs(auth,frozenDir,sessionHome) {
  const deny=[auth.auth.home,sessionHome,path.join(process.env.HOME||os.homedir(),'.credentials')];
  const filesystem=Object.fromEntries([...deny.map(directory=>[directory,'deny']),[frozenDir,'read']]);
  const toml=value=>value&&typeof value==='object'
    ? `{${Object.entries(value).map(([key,entry])=>`${JSON.stringify(key)}=${toml(entry)}`).join(',')}}`
    : JSON.stringify(value);
  return [...auth.args,
    '-c','default_permissions="workflow_parent"','-c',`permissions=${toml({workflow_parent:{extends:':workspace',filesystem,network:{enabled:true}}})}`,
    '-c','approval_policy="never"','--enable','multi_agent_v2',
    'exec','--ephemeral','--skip-git-repo-check','--json','-'];
}

function stopGroup(child) {
  if(!child.pid)return;
  try{process.kill(-child.pid,'SIGKILL');}
  catch(error){if(error.code!=='ESRCH')throw error;}
}

function execute({spawnProcess,command,args,options,prompt,stdout,stderr,deadlineMs,signal}) {
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{...options,detached:true,stdio:['pipe','pipe','pipe']});
    let reason,logBytes=0;
    function stop(code) {
      reason??=code;
      try{stopGroup(child);}
      catch{reason='workflow_parent_stop_unconfirmed';}
    }
    const output=file=>chunk=>{
      if(reason)return;
      logBytes+=chunk.length;
      if(logBytes>maxLogBytes){stop('workflow_parent_log_limit');return;}
      try{fs.writeFileSync(file,chunk);}
      catch{stop('workflow_parent_log_failed');}
    };
    child.stdout.on('data',output(stdout));
    child.stderr.on('data',output(stderr));
    child.stdin.on('error',()=>stop('workflow_parent_input_delivery_failed'));
    child.once('error',()=>stop('workflow_parent_spawn_failed'));
    const abort=()=>stop('workflow_parent_aborted');
    const timer=setTimeout(()=>stop('workflow_parent_deadline'),Math.max(0,deadlineMs-Date.now()));
    signal?.addEventListener('abort',abort,{once:true});
    child.once('close',(code,exitSignal)=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      try{stopGroup(child);}
      catch{reason='workflow_parent_stop_unconfirmed';}
      if(reason||code!==0||exitSignal)reject(Error(reason??'workflow_parent_process_failed'));
      else resolve(code);
    });
    if(signal?.aborted)abort();
    else child.stdin.end(prompt);
  });
}

export async function runCodexWorkflowParent({
  codex,codexAuth,sourceDir,runDir,taskId,runId,workflowSkill,supportFiles=[],input,resources,deadlineMs,cleanupDeadlineMs,signal,
},{spawnProcess=spawn}={}) {
  const now=Date.now(),stopDeadline=cleanupDeadlineMs??deadlineMs;
  requireCondition(uuid.test(taskId)&&uuid.test(runId)&&Number.isSafeInteger(deadlineMs)
    &&deadlineMs>now&&Number.isSafeInteger(stopDeadline)&&stopDeadline>=deadlineMs&&stopDeadline-now<=86400000
    &&Array.isArray(supportFiles)&&supportFiles.length<=200,'workflow_parent_request_invalid');
  requireCondition(!signal?.aborted,'workflow_parent_aborted');
  requireCondition(path.isAbsolute(codex?.command??'')&&sha256.test(codex.command_sha256??'')
    &&hash(fs.readFileSync(codex.command))===codex.command_sha256,'workflow_parent_command_drift');
  const auth=prepareCodexAuth(codexAuth,{codex});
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
  const frozen=path.join(directory,'frozen'),workspace=path.join(directory,'workspace'),sessionHome=path.join(directory,'session-auth');
  for(const dir of [frozen,workspace,sessionHome])fs.mkdirSync(dir,{mode:0o700});
  for(const file of files){
    const target=path.join(frozen,file.path);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,file.bytes,{flag:'wx',mode:0o400});
  }
  const inputPath=path.join(frozen,'workflow-run-input.json');
  fs.writeFileSync(inputPath,JSON.stringify({task_id:taskId,run_id:runId,deadline_ms:deadlineMs,cleanup_deadline_ms:stopDeadline,input:inputValue,resources:projectedResources}),{flag:'wx',mode:0o400});
  const prompt=`读取 Workflow Skill ${path.join(frozen,workflowSkill.path)} 和任务输入 ${inputPath}，按该 Skill 执行本次任务。业务动作遵守 deadline_ms，cleanup_deadline_ms 只供收尾。\n`;
  const transcriptPath=path.join(directory,'native.jsonl');
  let stdout,stderr;
  try{
    const authFile=fs.openSync(path.join(auth.auth.home,'auth.json'),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      const stat=fs.fstatSync(authFile);
      requireCondition(stat.isFile()&&stat.uid===process.getuid()&&(stat.mode&0o777)===0o600
        &&stat.size<=65536,'codex_auth_unavailable');
      fs.writeFileSync(path.join(sessionHome,'auth.json'),fs.readFileSync(authFile),{flag:'wx',mode:0o600});
    }finally{fs.closeSync(authFile);}
    const env=codexAuthEnvironment(Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL','TERM']
      .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]])),{...auth.auth,home:sessionHome});
    stdout=fs.openSync(transcriptPath,'wx',0o600);
    stderr=fs.openSync(path.join(directory,'stderr.log'),'wx',0o600);
    const exit_code=await execute({spawnProcess,command:codex.command,args:launchArgs(auth,frozen,sessionHome),
      options:{cwd:workspace,env},prompt,stdout,stderr,deadlineMs:stopDeadline,signal});
    return {exit_code,transcript_path:transcriptPath};
  }finally{
    if(stderr!==undefined)fs.closeSync(stderr);
    if(stdout!==undefined)fs.closeSync(stdout);
    fs.rmSync(sessionHome,{recursive:true,force:true});
  }
}
