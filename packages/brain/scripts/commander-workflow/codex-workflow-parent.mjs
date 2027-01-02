import {activityTransitions} from './activity-transitions.mjs';
import {verificationPrompt} from './verification-channel.mjs';
import {privateFile,pendingTools} from './native-recovery.mjs';
import {prepareCapabilities} from './workflow-capabilities.mjs';
import {readRunReview,readWorkflowResult} from './workflow-result.mjs';
import {activityProgressMcpArgs, progressServer, readActivityProgress} from './activity-progress-mcp.mjs';
import {workflowSession} from './workflow-app-server.mjs';
import {prepareWorkflowRoles} from './workflow-agent-roles.mjs';
import {setTimeout as delay} from 'node:timers/promises';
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

// Keep the established receipt vocabulary for published verifiers.
function receiptEvent({method,params}) {
  if(method==='thread/started')return {type:'thread.started',thread_id:params.thread.id};
  if(method==='turn/completed')return {type:'turn.'+params.turn.status,thread_id:params.threadId};
  if(method==='thread/goal/updated')return {type:'goal.updated',thread_id:params.threadId,status:params.goal?.status};
  if(method==='item/started'&&['commandExecution','fileChange','mcpToolCall','collabAgentToolCall','dynamicToolCall'].includes(params.item?.type))
    return {type:'item.started',thread_id:params.threadId,item:{id:params.item.id,type:params.item.type}};
  if(method!=='item/completed')return;
  const item=params.item;
  if(item.type==='subAgentActivity'&&item.kind==='started')
    return {type:'child.started',thread_id:params.threadId,child_id:item.agentThreadId};
  if(item.type==='collabAgentToolCall')return {type:'item.completed',thread_id:params.threadId,
    item:{type:'collab_tool_call',id:item.id,tool:item.tool,status:item.status,
      sender_thread_id:item.senderThreadId,receiver_thread_ids:item.receiverThreadIds}};
  if(item.type==='commandExecution')return {type:'item.completed',thread_id:params.threadId,
    item:{type:'command_execution',id:item.id,command:item.command,exit_code:item.exitCode,
      aggregated_output:item.aggregatedOutput,status:item.status}};
  return {type:'item.completed',thread_id:params.threadId,item:{type:item.type,id:item.id}};
}

function sessionRow(thread_id,activity_id,model) {
  return {
    thread_id,activity_id,
    model:typeof model==='string'&&/^[a-zA-Z0-9._:/-]{1,128}$/.test(model)?model:null,
    started_at:null,ended_at:null,status:'unknown',
    tokens_in:null,tokens_out:null,cached_tokens:null,
  };
}

const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const timestamp=seconds=>count(seconds)!==null&&seconds<=253402300799
  ?new Date(seconds*1000).toISOString():null;

function restoreSession(sessions,parent,keys,children,event) {
  const row=event.session;
  const id=row?.thread_id;
  const previous=sessions.get(id);
  const invalid='workflow_recovery_session_invalid';
  requireCondition(event.thread_id===parent&&typeof id==='string'&&uuid.test(id),invalid);
  const shape=sessionRow(id,row.activity_id,row.model);
  requireCondition(Object.keys(row).length===Object.keys(shape).length&&
    Object.keys(shape).every(key=>Object.hasOwn(row,key))&&shape.model===row.model,invalid);
  requireCondition(id===parent?row.activity_id===null:
    sessions.has(parent)&&children.has(id)&&keys.has(row.activity_id),invalid);
  if(previous)requireCondition(previous.activity_id===row.activity_id&&previous.model===row.model&&
    (previous.started_at===null||previous.started_at===row.started_at),invalid);
  for(const time of [row.started_at,row.ended_at])
    requireCondition(time===null||typeof time==='string'&&timestamp(Date.parse(time)/1000)===time,invalid);
  requireCondition(['unknown','completed','aborted'].includes(row.status)&&
    (!row.ended_at||row.status!=='unknown'&&(!row.started_at||row.started_at<=row.ended_at)),invalid);
  for(const value of [row.tokens_in,row.tokens_out,row.cached_tokens])
    requireCondition(count(value)===value,invalid);
  requireCondition(row.cached_tokens===null||row.tokens_in!==null&&row.cached_tokens<=row.tokens_in,invalid);
  sessions.set(id,row);
}

// Only the bound parent can associate a child with a frozen Activity.
// Session completion is independent of the Workflow's delivery verdict.
function observeSession(sessions,parent,activityKeys,{method,params},instances=[]) {
  const row=sessions.get(params?.threadId);
  if(!row)return;
  const {turn,item,tokenUsage}=params;
  if(method==='item/completed'&&row.thread_id===parent&&item?.type==='subAgentActivity'&&item.kind==='started'){
    const name=typeof item.agentPath==='string'&&item.agentPath.startsWith('/root/')
      ?item.agentPath.slice(6):'';
    const key=activityKeys.includes(name)?name:name.replace(/__retry_(?:[2-9]|[1-9][0-9]+)$/,'');
    if(instances.some(check=>key===check.key+'_readback'))return;
    const id=item.agentThreadId;
    if(activityKeys.includes(key)&&typeof id==='string'&&uuid.test(id)&&!sessions.has(id)){
      sessions.set(id,sessionRow(id,key,item.model));
      return sessions.get(id);
    }
  }else if(method==='thread/tokenUsage/updated'&&tokenUsage?.total){
    // Totals are cumulative. Cached input is a subset of input, not a separate charge.
    const total=tokenUsage.total;
    row.tokens_in=count(total.inputTokens);
    row.tokens_out=count(total.outputTokens);
    const cached=count(total.cachedInputTokens);
    row.cached_tokens=row.tokens_in!==null&&cached<=row.tokens_in?cached:null;
    return row;
  }else if(turn&&(method==='turn/started'||method==='turn/completed')){
    row.started_at??=timestamp(turn.startedAt);
    const done=method==='turn/completed';
    row.ended_at=done?timestamp(turn.completedAt):null;
    row.status=!done?'unknown':turn.status==='completed'?'completed':'aborted';
    return row;
  }
}

async function execute(config) {
  const {signal,businessDeadlineMs,options,stdout,stderr}=config;
  const progressKeys=new Set(config.activityKeys);
  const sessions=new Map();
  const tools=pendingTools();
  let threadId=config.checkpoint?.thread_id,logBytes=0;
  if(config.checkpoint){
    requireCondition(uuid.test(threadId),'workflow_recovery_thread_drift');
    const children=new Set();
    const history=privateFile(path.join(options.cwd,'../native.jsonl'),maxLogBytes);
    requireCondition(history.endsWith('\n'),'workflow_recovery_transcript_incomplete');
    let bound=false;
    for(const line of history.trimEnd().split('\n')){
      const event=JSON.parse(line);
      if(event.type==='thread.started'&&event.thread_id===threadId)bound=true;
      if(event.type==='child.started'&&event.thread_id===threadId)children.add(event.child_id);
      if(event.type==='activity.transition'&&event.thread_id===threadId)config.flow?.restore(event.input);
      if(event.type==='session.snapshot')restoreSession(sessions,threadId,progressKeys,children,event);
      tools.observe(event);
    }
    requireCondition(bound&&sessions.has(threadId),'workflow_recovery_transcript_unbound');
    logBytes=Buffer.byteLength(history);
  }
  function record(event) {
    if(!event)return;
    tools.observe(event);
    const line=Buffer.from(JSON.stringify(event)+'\n');
    fs.writeFileSync(stdout,line);
  }
  function onThread(id,model) {
    requireCondition(uuid.test(id)&&(!threadId||id===threadId),'workflow_parent_thread_invalid');
    if(threadId)return;
    fs.writeFileSync(path.join(options.cwd,'../thread.json'),JSON.stringify({
      task_id:config.taskId,run_id:config.runId,thread_id:id,
    }),{flag:'wx',mode:0o600});
    threadId=id;
    sessions.set(id,sessionRow(id,null,model));
    record({type:'session.snapshot',thread_id:id,session:sessions.get(id)});
  }
  let backoffMs=0;
  while(true){
    requireCondition(!signal?.aborted,'workflow_parent_aborted');
    requireCondition(Date.now()<businessDeadlineMs,'workflow_parent_deadline');
    if(threadId){
      config.verifyFrozen(threadId);
      tools.check();
      record({type:'thread.recovering',thread_id:threadId});
    }
    const observer=config.verification?.mode==='managed'?config.verification.attach({
      workspace:options.cwd,taskId:config.taskId,runId:config.runId,resources:config.resources,
    }):undefined;
    const reportProgress=progress=>{
      record({type:'activity.progress',thread_id:threadId,...progress});
      config.report?.(progress);
    };
    const completed=await startServer(config,{threadId,onThread,record,reportProgress,receive(message){
      observer?.observe(threadId,message);
      const session=observeSession(sessions,threadId,config.activityKeys,message,config.verification?.instances);
      if(session&&session.thread_id!==message.params.threadId){
        if(!config.flow)config.report?.({action:'start',id:session.activity_id});
        else requireCondition(config.flow.observedStart(session.activity_id),'workflow_parent_activity_order');
      }
      const progress=!config.flow&&readActivityProgress(message,progressKeys,threadId);
      if(progress)reportProgress(progress);
      const event=receiptEvent(message);
      if(observer&&event?.item?.type==='command_execution'){
        delete event.item.aggregated_output;
        delete event.item.command;
      }
      record(event);
      if(session)record({type:'session.snapshot',thread_id:threadId,session});
    },consume(chunk,isError){
      logBytes+=chunk.length;
      requireCondition(logBytes<=maxLogBytes,'workflow_parent_log_limit');
      if(isError)fs.writeFileSync(stderr,chunk);
    }});
    if(completed){
      if(config.checkpoint)tools.check();
      return [...sessions.values()];
    }
    requireCondition(threadId,'workflow_parent_process_failed');
    const remaining=businessDeadlineMs-Date.now();
    if(backoffMs&&remaining>0){
      try{await delay(Math.min(backoffMs,remaining),undefined,{signal});}
      catch(error){
        requireCondition(!signal?.aborted,'workflow_parent_aborted');
        throw error;
      }
    }
    backoffMs=backoffMs?Math.min(backoffMs*2,30000):250;
  }
}

function startServer({verification,flow,taskId,runId,businessDeadlineMs,spawnProcess,command,args,options,prompt,deadlineMs,signal,registerAgentRoot,registerServer},session) {
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(command,args,{...options,detached:true,stdio:['pipe','pipe','pipe']});
    let reason,closed=false,finished=false,accept,checkpointWrite;
    function stop(code) {
      reason??=code;
      try{stopGroup(child);}
      catch{reason='workflow_parent_stop_unconfirmed';}
    }
    const decoder=new StringDecoder('utf8');
    let pending='';
    child.stdout.on('data',chunk=>{
      if(reason)return;
      try{
        session.consume(chunk,false);
        const lines=(pending+decoder.write(chunk)).split('\n');
        pending=lines.pop();
        for(const line of lines){
          if(!line.trim()||finished||reason)continue;
          const message=JSON.parse(line);
          session.receive(message);
          accept(message);
        }
      }catch(error){stop(error.message==='workflow_parent_log_limit'?error.message:'workflow_parent_protocol_invalid');}
    });
    child.stderr.on('data',chunk=>{
      if(reason)return;
      try{session.consume(chunk,true);}
      catch{stop('workflow_parent_log_failed');}
    });
    child.stdin.on('error',err=>{
      if(!finished&&err.code!=='EPIPE')stop('workflow_parent_input_delivery_failed');
    });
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
      await checkpointWrite;
      const revoke=await registration.catch(()=>{reason??='workflow_parent_registration_failed';});
      try{await revoke?.();}
      catch{reason??='workflow_parent_revocation_failed';}
      if(reason)reject(Error(reason));
      else if(finished&&(code!==0||exitSignal))reject(Error('workflow_parent_process_failed'));
      else resolve(finished);
    });
    if(signal?.aborted)abort();
    registration.then(()=>{
      if(reason||closed)return;
      accept=workflowSession({verification,flow,record:session.record,reportProgress:session.reportProgress,
        send:message=>{
          if(['thread/start','thread/goal/set','thread/resume'].includes(message.method)&&Date.now()>=businessDeadlineMs)return stop('workflow_parent_deadline');
          const send=()=>{
            if(reason||closed||finished)return;
            if(signal?.aborted)return stop('workflow_parent_aborted');
            if(Date.now()>=businessDeadlineMs)return stop('workflow_parent_deadline');
            child.stdin.write(JSON.stringify(message)+'\n');
          };
          if(registerServer&&['thread/goal/set','thread/resume'].includes(message.method)){
            checkpointWrite=registerServer(child.pid,message.params.threadId,prompt).then(send).catch(error=>{
              const code=/^workflow_recovery_[a-z_]+$/.test(error.message)?error.message:'workflow_recovery_registration_failed';
              if(closed)reason??=code;
              else stop(code);
            });
          }else child.stdin.write(JSON.stringify(message)+'\n');
        },
        taskId,runId,businessDeadlineMs,workspace:options.cwd,prompt,onThread:session.onThread,threadId:session.threadId,
        finish(){finished=true;child.stdin.end();},fail:stop,
      });
    }).catch(()=>stop('workflow_parent_registration_failed'));
  });
}

export async function runCodexWorkflowParent({
  codex,codexAuth,sourceDir,runDir,taskId,runId,workflowSkill,supportFiles=[],input,resources,deadlineMs,cleanupDeadlineMs,signal,registerAgentRoot,
  verification,contract,activityKeys=[],onActivityProgress,agentSelection,checkpoint,registerServer,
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
  const {__run_insights:run_insights,...inputValue}=projectWorkflowAgentInput(input);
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
  const recovering=!!checkpoint;
  if(recovering)requireCondition(registerServer&&privateDir(directory)===directory,'workflow_recovery_directory_invalid');
  else try{fs.mkdirSync(directory,{mode:0o700});}
  catch(error){if(error.code==='EEXIST')throw Error('workflow_parent_already_started');throw error;}
  const frozen=path.join(directory,'frozen'),workspace=path.join(directory,'workspace');
  for(const dir of [frozen,workspace]){
    if(recovering)requireCondition(privateDir(dir)===dir,'workflow_recovery_directory_invalid');
    else fs.mkdirSync(dir,{mode:0o700});
  }
  if(!recovering)for(const file of files){
    const target=path.join(frozen,file.path);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,file.bytes,{flag:'wx',mode:0o400});
  }
  const inputPath=path.join(frozen,'workflow-run-input.json');
  const expectedInput=JSON.stringify({task_id:taskId,run_id:runId,deadline_ms:deadlineMs,cleanup_deadline_ms:stopDeadline,input:inputValue,resources:projectedResources,run_insights});
  function verifyFrozen(threadId){
    const bind=JSON.parse(privateFile(path.join(directory,'thread.json'),4096));
    requireCondition(bind.task_id===taskId&&bind.run_id===runId&&bind.thread_id===threadId,'workflow_recovery_thread_drift');
    for(const file of files)frozenFile(frozen,{path:file.path,sha256:hash(file.bytes)});
    requireCondition(privateFile(inputPath,4*maxFileBytes)===expectedInput,'workflow_recovery_input_drift');
  }
  if(!recovering)fs.writeFileSync(inputPath,expectedInput,{flag:'wx',mode:0o400});
  const flow=contract&&verification?.mode==='managed'?activityTransitions(contract,verification,deadlineMs):undefined;
  const progress = flow?.prompt??(typeof onActivityProgress==='function'&&activityKeys.length
    ? `\n冻结 Activity ID（依工作流顺序）：${activityKeys.join('、')}。若派子 Agent，首次 task_name 使用该 Activity ID；同一步新建线程时追加 __retry_2、__retry_3 等，避开所有冻结 ID 和已用名称。主 Agent 在每项实际派给子 Agent 或亲自执行前调用 ${progressServer}.report，参数为 {id:该项 ID, action:"start"}。收到该项交接后上报 "delivered"，失败上报 "fail"。此工具只上报进度，随后继续按 Skill 执行。\n`
    : '');
  const capabilities=await prepareCapabilities({directory,workspace,runId,deadlineMs,recovering,skill:files[0].bytes});
  const reading=[
    '主子 Agent 在工作目录执行已授权的副作用脚本用 node "$CECELIA_NATIVE_ACTION_CLI" <稳定动作键> <工作区或冻结目录内的 js/mjs/cjs、py、sh 脚本> [参数...]。键用步骤和目标的稳定标识，限英文、数字及 ._:-，交接、恢复和重试沿用原键，仅新授权动作另取键。禁止传凭据。结果写文件，成功仅返回脚本退出回执，业务效果仍须核实。脚本失败时，首次 native_action_pending 和 .native-action-<动作键的 SHA-256>/diagnostic.json 仅提供退出码、信号、超时或启动失败诊断，不证明业务结果。未决或冲突只查证，不换键或直接重放。只读复查直接执行。',
    'Node 脚本用 require 时选 .cjs，用 import 时选 .mjs。先在同目录用同解释器、同扩展名的无副作用探针核实模块环境，禁止试跑业务脚本。native_action_unclaimed_require_in_esm 表示本次未认领，核实原键仍无记录且原授权有效后，可改用 .cjs 沿用原键执行。已有记录按原回执核对，未决或冲突不得重放。',
    '遵守授权边界，分段读全本步冻结 Skill，单独读取时可设 max_output_tokens=20000。核对首尾和中段，遇截断或省略须按行缩小范围从原件补读，长行按字符分段。其他工具保持短回显。',
    '从工作目录相邻的 ../frozen/workflow-run-input.json 按需提取本步所需的授权字段，不回显整份输入或凭据。核对 task_id、run_id，按索引查交接原件，缺证先回查，不能以候选 ID 代替资格或动作回执。',
  ].join('\n');
  const childInstructions=[reading,capabilities?.instructions].filter(Boolean).join('\n');
  const roles=prepareWorkflowRoles(directory,agentSelection,activityKeys,childInstructions,recovering);
  const reviewPolicy=JSON.parse(fs.readFileSync(new URL('./run-review-policy.json',import.meta.url),'utf8'));
  if(capabilities)reviewPolicy.push(capabilities.instructions);
  if(agentSelection?.review_instructions)reviewPolicy.push(agentSelection.review_instructions);
  const handoff=[
    reading,
    '交接带上本步冻结 Skill 路径、主机说明、授权边界和上述读取要求，不传凭据。核对 task_id、run_id，仅复用作用域匹配且在有效期内的证据，仅传增量及原件索引（冻结输入路径、工作目录 evidence 下的文件位置）。动态页面、租约与写后结果须重新核实。',
    '派出子 Agent 后用 wait_agent 等交件，最早租约到期或任务截止前留足介入时间，避免频繁轮询，核实回执后继续。',
  ].join('\n');
  const prompt=`${roles.prompt}分段完整读取 Workflow Skill ${path.join(frozen,workflowSkill.path)}，按需查任务输入 ${inputPath}，按该 Skill 执行本次任务。业务动作遵守 deadline_ms，cleanup_deadline_ms 只供收尾。\n${handoff}\n${verification?verificationPrompt(verification.instances,verification.mode,verification.readKeys):''}${progress}\n${reviewPolicy.join('\n')}`;
  const transcriptPath=path.join(directory,'native.jsonl');
  let stdout,stderr;
  try{
    const env=codexAuthEnvironment(Object.fromEntries(['PATH','HOME','TMPDIR','LANG','LC_ALL','TERM']
      .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]])),auth.auth);
    env.CECELIA_NATIVE_ACTION_CLI=path.join(import.meta.dirname,'native-action.mjs');
    env.CECELIA_NATIVE_ACTION_SCOPE=hash(JSON.stringify([workspace,hash(fs.readFileSync(inputPath))]));
    if(capabilities)Object.assign(env,capabilities.env);
    const businessSocket=process.env.FOUNDATION_BUSINESS_SOCKET;
    if(registerAgentRoot&&businessSocket!==undefined){
      requireCondition(path.isAbsolute(businessSocket)&&!/[\x00-\x1f]/.test(businessSocket)
        &&Buffer.byteLength(businessSocket)<=103,'workflow_parent_business_socket_invalid');
      env.FOUNDATION_BUSINESS_SOCKET=businessSocket;
    }
    const openLog=file=>{
      if(!recovering)return fs.openSync(file,'wx',0o600);
      const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      const info=fs.fstatSync(fd);
      if(info.isFile()&&info.nlink===1&&info.uid===process.getuid()&&!(info.mode&0o077))return fd;
      fs.closeSync(fd);
      throw Error('workflow_recovery_log_invalid');
    };
    stdout=openLog(transcriptPath);
    stderr=openLog(path.join(directory,'stderr.log'));
    // 主线程显式回执与 App Server 的真实子线程启动互补。两者都不代替交付验收。
    const started=new Set();
    const report=progress&&onActivityProgress?event=>{
      if(event.action==='start'){
        if(started.has(event.id))return;
        started.add(event.id);
      }
      onActivityProgress(event);
    }:undefined;
    const agent_sessions=await execute({verification,flow,resources:projectedResources,checkpoint,registerServer,verifyFrozen,activityKeys,report,spawnProcess,command:codex.command,args:[...auth.args,...roles.args,
      '-c','skills.include_instructions=false','-c','tool_output_token_limit=1536','--enable','multi_agent_v2',
      ...(progress&&!flow?activityProgressMcpArgs(activityKeys):[]),
      'app-server','--listen','stdio://'],taskId,runId,
      options:{cwd:workspace,env},prompt,stdout,stderr,businessDeadlineMs:deadlineMs,deadlineMs:stopDeadline,signal,registerAgentRoot});
    if(verification&&!['failed','needs_review'].includes(readWorkflowResult(root)?.status)){
      flow?.requireComplete();
      verification.requireComplete();
    }
    const run_review=readRunReview(root,{task_id:taskId,run_id:runId,
      contract:{activities:activityKeys.map(key=>({key}))}});
    return {exit_code:0,transcript_path:transcriptPath,agent_sessions,...(run_review?{run_review}:{})};
  }finally{
    if(stderr!==undefined)fs.closeSync(stderr);
    if(stdout!==undefined)fs.closeSync(stdout);
  }
}
