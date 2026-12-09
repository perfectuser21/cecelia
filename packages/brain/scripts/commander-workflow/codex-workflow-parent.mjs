import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {prepareCodexAuth, codexAuthEnvironment} from '../coding-workflow/lib/codex-auth.mjs';
import {verifyNativeWorkflowDelegation} from './native-workflow-delegation-evidence.mjs';
import {createWorkflowScopedToolAuthority} from './workflow-scoped-tool-authority.mjs';
import {maxPngBytes,pngSignature} from './registered-image.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const maxFileBytes = 1024 * 1024;
const maxLogBytes = 32 * maxFileBytes;
const toolName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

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

function frozenToolAuthority(authority, activityKeys) {
  if (authority===undefined) return undefined;
  requireCondition(object(authority) && typeof authority.namespace==='string' && toolName.test(authority.namespace)
    && typeof authority.description==='string' && authority.description.trim()
    && Array.isArray(authority.tools) && authority.tools.length>0 && authority.tools.length<=100
    && Array.isArray(authority.activities) && authority.activities.length===activityKeys.length
    && typeof authority.executeAuthorizedTool==='function', 'workflow_parent_tool_authority_invalid');
  const names = new Set();
  const tools = authority.tools.map(spec => {
    requireCondition(object(spec) && typeof spec.name==='string' && toolName.test(spec.name) && !names.has(spec.name)
      && typeof spec.description==='string' && spec.description.trim() && object(spec.inputSchema)
      && spec.inputSchema.type==='object', 'workflow_parent_tool_authority_invalid');
    names.add(spec.name);
    return {type:'function',name:spec.name,description:spec.description,inputSchema:structuredClone(spec.inputSchema)};
  });
  const used = new Set();
  const activities = activityKeys.map((key,index) => {
    const entry=authority.activities[index];
    requireCondition(entry?.key===key && Array.isArray(entry.tools) && new Set(entry.tools).size===entry.tools.length
      && entry.tools.every(name=>names.has(name)), 'workflow_parent_tool_authority_invalid');
    entry.tools.forEach(name=>used.add(name));
    return {key,tools:[...entry.tools]};
  });
  requireCondition(used.size===names.size && Buffer.byteLength(JSON.stringify(tools))<=maxFileBytes,
    'workflow_parent_tool_authority_invalid');
  return {namespace:authority.namespace,activities,execute:authority.executeAuthorizedTool,
    specifications:[{type:'namespace',name:authority.namespace,description:authority.description,tools}]};
}

function nativeToolResult(result, structured) {
  requireCondition(object(result), 'workflow_parent_tool_response_invalid');
  if (result.success===false) {
    requireCondition(Object.keys(result).length===2 && typeof result.errorMessage==='string' && result.errorMessage.trim()
      && Buffer.byteLength(result.errorMessage)<=2000, 'workflow_parent_tool_response_invalid');
    return structured ? {success:false,errorMessage:result.errorMessage}
      : {success:false,contentItems:[{type:'inputText',text:result.errorMessage}]};
  }
  const hasImage=Object.hasOwn(result,'image');
  requireCondition(result.success===true && Object.keys(result).length===(hasImage?3:2) && Object.hasOwn(result,'structuredContent'),
    'workflow_parent_tool_response_invalid');
  const encoded=JSON.stringify(result.structuredContent,(_key,value)=>{
    requireCondition(typeof value!=='undefined' && typeof value!=='function' && typeof value!=='symbol'
      && (typeof value!=='number' || Number.isFinite(value)), 'workflow_parent_tool_response_invalid');
    return value;
  });
  requireCondition(typeof encoded==='string' && Buffer.byteLength(encoded)<=maxFileBytes,'workflow_parent_tool_response_invalid');
  if (hasImage) {
    const image=result.image;
    requireCondition(!structured && object(image) && Object.keys(image).length===3 && image.type==='image'
      && image.mimeType==='image/png' && typeof image.data==='string' && image.data.length<=4*Math.ceil(maxPngBytes/3),
    'workflow_parent_tool_response_invalid');
    const bytes=Buffer.from(image.data,'base64');
    requireCondition(bytes.length<=maxPngBytes && bytes.subarray(0,pngSignature.length).equals(pngSignature)
      && bytes.toString('base64')===image.data,'workflow_parent_tool_response_invalid');
    return {success:true,contentItems:[
      {type:'inputText',text:encoded},
      {type:'inputImage',imageUrl:'data:image/png;base64,'+image.data},
    ]};
  }
  return structured ? {success:true,structuredContent:JSON.parse(encoded)}
    : {success:true,contentItems:[{type:'inputText',text:encoded}]};
}

function launchPrompt(workflowSkill, activities, inputPath, toolAuthority) {
  return [
    '你是本轮唯一的无头主 Codex。先使用只读命令打开冻结的 Workflow Skill，按其方法组织本轮工作。',
    `Workflow Skill 文件：${workflowSkill}`,
    '为保存可核验的读档证据，用一次独立的 cat 命令读取这一个绝对路径。读取任务输入时另发一条命令。',
    `本轮任务、运行身份和已授予的输入：${inputPath}`,
    `冻结的 Activity 顺序和各自 Skill：${JSON.stringify(activities)}`,
    '每个 Activity 使用原生 spawn_agent，工具要求可用时设 fork_context=false。在委派消息里给出对应 Skill 的绝对路径。每个子 Agent 自己用一次独立的 cat 命令读取这一份 Skill，再按已交付的工具和现场结果执行。',
    '主 Agent 等待该子 Agent 返回并按 Workflow Skill 核对交接，再委派下一项。每个 Activity 使用独立子 Agent，子 Agent 的名称使用对应 Activity key。',
    '主 Agent 不替子 Agent 完成 Activity，不执行预制业务脚本，不用 shell 启动另一个 Codex。工具未提供时保留证据并报告缺项。',
    ...(toolAuthority?['本轮动态工具只能由完成指定 Skill 读取的当前 Activity 子 Agent 调用。主 Agent 不调用这些工具。']:[]),
    ...(toolAuthority?.specifications[0].tools.some(tool=>tool.name==='activity_deliver')?[
      '每个子 Agent 读取自己的 Skill 后，用 activity_input 领取合同映射后的输入。按 Skill 完成后，用 activity_deliver 提交实际提案和证据。等待独立核验回执，主 Agent 依回执决定下一项。',
    ]:[]),
    '最终报告实际进度和证据路径。该报告只用于交接，成功仍需由外部证据核验。',
  ].join('\n');
}

function launchArgs(codex, auth, frozenDir, sessionHome, toolAuthority) {
  // Reuse the deployment auth policy and narrow the model's writable area to its workspace.
  const base = {
    extends: ':workspace',
    filesystem: {[auth.auth.home]:'deny', [sessionHome]:'deny', [path.join(process.env.HOME || os.homedir(),'.credentials')]:'deny', [frozenDir]:'read'},
    network: {enabled:false},
  };
  const toml = value => value && typeof value === 'object'
    ? `{${Object.entries(value).map(([key,val]) => `${JSON.stringify(key)}=${toml(val)}`).join(',')}}`
    : JSON.stringify(value);
  return [...(codex.args ?? []), ...auth.args,
    '-c','default_permissions="workflow_parent"', '-c',`permissions=${toml({workflow_parent:base})}`,
    'app-server','--stdio','--enable','multi_agent_v2',
    ...(toolAuthority?['--enable','multi_agent_v2_dynamic_tools']:[])];
}

function stopGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid,'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function invoke(launch, paths, args, prompt, onEvent, spawnProcess) {
  const env = codexAuthEnvironment(Object.fromEntries(
    ['PATH','HOME','TMPDIR','LANG','LC_ALL','TERM'].filter(key => process.env[key] !== undefined).map(key => [key,process.env[key]])),
  {...launch.auth,home:paths.sessionHome});
  const transcript = fs.openSync(paths.transcriptPath,'wx',0o600);
  let stderr;
  try {
    stderr = fs.openSync(paths.stderrPath,'wx',0o600);
    const child = spawnProcess(launch.command,args,{cwd:paths.workspace,env,detached:true,stdio:['pipe','pipe','pipe']});
    let reason, parentThreadId, parentTurnId, shutdownRequested=false, parentCompleted=false;
    let pending = '', logBytes = 0, phase = 1;
    const parentResponses = new Map();
    const toolAbort=new AbortController();
    const pendingTools=new Set();
    const requestIds=new Set();
    const earlyNotifications=[];
    let toolScope;
    const tools=launch.toolAuthority;
    const decoder = new StringDecoder('utf8');
    const stop = code => {
      reason ??= code;
      toolAbort.abort();
      try { stopGroup(child); } catch { reason='workflow_parent_stop_unconfirmed'; }
    };
    const canceled = () => stop('workflow_parent_aborted');
    function send(method, params, id) {
      child.stdin.write(JSON.stringify({method,params,...(id===undefined?{}:{id})})+'\n');
    }
    function handleToolRequest(event) {
      requireCondition(event.method==='item/tool/call' && tools && !toolAbort.signal.aborted && Number.isSafeInteger(event.id)
        && event.id>=0 && !requestIds.has(event.id),'workflow_parent_server_request_unsupported');
      requestIds.add(event.id);
      const structured=event.params?.supportedResultFormat==='structuredContent';
      const reply=result=>child.stdin.write(JSON.stringify({id:event.id,result:nativeToolResult(result,structured)})+'\n');
      const grant=toolScope?.consumeDynamic(event.params);
      if (grant?.status!=='authorized') {
        reply({success:false,errorMessage:'workflow_tool_not_authorized'});
        return;
      }
      const running=Promise.resolve().then(()=>{
        if (toolAbort.signal.aborted) throw Error('workflow_parent_aborted');
        return tools.execute(grant,{signal:toolAbort.signal,deadlineMs:launch.deadlineMs});
      });
      pendingTools.add(running);
      running.then(result=>{
        pendingTools.delete(running);
        if (!toolAbort.signal.aborted) {
          try { reply(result); } catch { stop('workflow_parent_tool_response_invalid'); }
        }
      },()=>{
        pendingTools.delete(running);
        if (!toolAbort.signal.aborted) stop('workflow_parent_tool_effect_unknown');
      });
    }
    function finishParent() {
      const response=parentResponses.get(parentTurnId);
      if (!response?.status) return;
      requireCondition(response.status==='completed','workflow_parent_turn_failed');
      requireCondition(pendingTools.size===0,'workflow_parent_tool_effect_pending');
      requireCondition(typeof response.text==='string' && response.text.trim()
        && Buffer.byteLength(response.text)<=maxFileBytes,'workflow_parent_output_invalid');
      fs.writeFileSync(paths.outputPath,response.text,{flag:'wx',mode:0o600});
      parentCompleted=true;
      shutdownRequested=true;
      stopGroup(child);
    }
    function response(event) {
      requireCondition(event.id===phase && event.result && !event.error,'workflow_parent_rpc_failed');
      phase++;
      if (event.id===1) {
        send('initialized',{});
        send('thread/start',{cwd:paths.workspace,runtimeWorkspaceRoots:[paths.workspace],
          approvalPolicy:'never',permissions:'workflow_parent',ephemeral:true,
          ...(tools?{dynamicTools:tools.specifications}:{})},2);
      } else if (event.id===2) {
        parentThreadId=event.result.thread?.id;
        requireCondition(typeof parentThreadId==='string' && parentThreadId,'workflow_parent_native_invalid');
        send('turn/start',{threadId:parentThreadId,input:[{type:'text',text:prompt}]},3);
      } else if (event.id===3) {
        parentTurnId=event.result.turn?.id;
        requireCondition(typeof parentTurnId==='string' && parentTurnId,'workflow_parent_native_invalid');
        if (tools) {
          toolScope=createWorkflowScopedToolAuthority({parentThreadId,parentTurnId,serverName:tools.namespace,
            dynamicNamespace:tools.namespace,workflowSkillPath:tools.workflowSkillPath,activities:tools.activities});
          earlyNotifications.forEach(event=>toolScope.observe(event));
          earlyNotifications.length=0;
        }
        finishParent();
      } else throw Error('workflow_parent_native_invalid');
    }
    function parse(line) {
      if (!line.trim() || shutdownRequested) return;
      const event=JSON.parse(line);
      requireCondition(event && typeof event==='object','workflow_parent_native_invalid');
      if (event.id!==undefined) {
        if (event.method!==undefined) handleToolRequest(event);
        else response(event);
        return;
      }
      requireCondition(typeof event.method==='string','workflow_parent_native_invalid');
      if (toolScope) toolScope.observe(event);
      else if (tools && phase===3) {
        requireCondition(earlyNotifications.length<128,'workflow_parent_native_oversized');
        earlyNotifications.push(structuredClone(event));
      }
      onEvent?.(event);
      const params=event.params;
      if (!parentThreadId || params?.threadId!==parentThreadId) return;
      const text=event.method==='item/completed' && params.item?.type==='agentMessage'
        && params.item.phase==='final_answer' ? params.item.text : undefined;
      const turn=event.method==='turn/completed' ? params.turn : undefined;
      const id=turn?.id ?? params.turnId;
      if ((!turn && text===undefined) || typeof id!=='string') return;
      const prior=parentResponses.get(id) ?? {};
      parentResponses.set(id,{...prior,...(text===undefined?{}:{text}),...(turn?{status:turn.status}:{})});
      if (id===parentTurnId) finishParent();
    }
    const finished = new Promise((resolve,reject) => {
      child.once('error',() => stop('workflow_parent_spawn_failed'));
      child.stdin.on('error',() => { if (!shutdownRequested) stop('workflow_parent_input_delivery_failed'); });
      child.stdout.on('data', chunk => {
        if (reason) return;
        try {
          logBytes += chunk.length;
          requireCondition(logBytes<=maxLogBytes,'workflow_parent_native_oversized');
          fs.writeFileSync(transcript,chunk);
          const lines=(pending+decoder.write(chunk)).split('\n');
          pending=lines.pop();
          for (const line of lines) parse(line);
          requireCondition(Buffer.byteLength(pending)<=4*maxFileBytes,'workflow_parent_native_oversized');
        } catch (error) {
          stop(/^workflow_parent_[a-z_]+$/.test(error.message)?error.message:'workflow_parent_native_invalid');
        }
      });
      child.stderr.on('data', chunk => {
        if (reason) return;
        try {
          logBytes += chunk.length;
          requireCondition(logBytes<=maxLogBytes,'workflow_parent_native_oversized');
          fs.writeFileSync(stderr,chunk);
        } catch { stop('workflow_parent_stderr_failed'); }
      });
      const timer=setTimeout(() => stop('workflow_parent_deadline'),Math.max(0,launch.deadlineMs-Date.now()));
      launch.signal?.addEventListener('abort',canceled,{once:true});
      child.once('close',async (code,signal) => {
        clearTimeout(timer);
        launch.signal?.removeEventListener('abort',canceled);
        try {
          const interruptedTools=[...pendingTools];
          try { stopGroup(child); }
          finally {
            toolAbort.abort();
            await Promise.allSettled(interruptedTools);
          }
          requireCondition(interruptedTools.length===0,'workflow_parent_tool_stop_unconfirmed');
          if (reason) throw Error(reason);
          parse(pending+decoder.end());
          if (!shutdownRequested) requireCondition(code===0 && !signal,'workflow_parent_process_failed');
          requireCondition(parentCompleted,'workflow_parent_native_incomplete');
          resolve({parentThreadId,parentTurnId,transcriptPath:paths.transcriptPath,outputPath:paths.outputPath});
        } catch (error) { reject(error); }
      });
      if (launch.signal?.aborted) canceled();
      else send('initialize',{clientInfo:{name:'cecelia-workflow-parent',version:'1.0.0'},capabilities:{experimentalApi:true}},1);
    });
    return await finished;
  } finally {
    if (stderr!==undefined) fs.closeSync(stderr);
    fs.closeSync(transcript);
  }
}

// A terminal native turn proves only that the parent transport ended. Activity success and
// the parent/child relationship must be verified separately using trusted execution evidence.
export async function runCodexWorkflowParent({
  codex,codexAuth,sourceDir,runDir,taskId,runId,workflowSkill,activities,supportFiles=[],input,deadlineMs,signal,onEvent,toolAuthority,
},{spawnProcess=spawn}={}) {
  requireCondition(uuid.test(taskId) && uuid.test(runId)
    && Number.isSafeInteger(deadlineMs) && deadlineMs>Date.now() && deadlineMs-Date.now()<=86400000
    && Array.isArray(activities) && activities.length>0 && activities.length<=100
    && activities.every(a => typeof a?.key==='string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(a.key))
    && new Set(activities.map(a=>a.key)).size===activities.length
    && Array.isArray(supportFiles) && supportFiles.length<=100, 'workflow_parent_request_invalid');
  requireCondition(!signal?.aborted,'workflow_parent_aborted');
  requireCondition(path.isAbsolute(codex?.command ?? '') && sha256.test(codex.command_sha256 ?? '')
    && hash(fs.readFileSync(codex.command))===codex.command_sha256, 'workflow_parent_command_drift');
  const auth = prepareCodexAuth(codexAuth,{codex});
  requireCondition(auth,'workflow_parent_auth_required');
  requireCondition(typeof sourceDir==='string' && path.isAbsolute(sourceDir),'workflow_parent_directory_invalid');
  const root = privateDir(runDir), source = fs.realpathSync(sourceDir);
  const inputValue = projectWorkflowAgentInput(input);
  const tools=frozenToolAuthority(toolAuthority,activities.map(activity=>activity.key));
  const references = [workflowSkill, ...activities.map(a=>a.skill), ...supportFiles];
  let size=0;
  const files = references.map(reference => {
    const bytes = frozenFile(source,reference);
    size += bytes.length;
    requireCondition(size<=8*maxFileBytes,'workflow_parent_skill_oversized');
    return {path:reference.path,bytes};
  });
  requireCondition(new Set(files.map(file=>file.path)).size===files.length,'workflow_parent_skill_path');
  const directory = path.join(root,'workflow-agent');
  try { fs.mkdirSync(directory,{mode:0o700}); }
  catch (error) { if (error.code==='EEXIST') throw Error('workflow_parent_already_started'); throw error; }
  const frozenPath = path.join(directory,'frozen');
  const workspace = path.join(directory,'workspace');
  fs.mkdirSync(frozenPath,{mode:0o700});
  fs.mkdirSync(workspace,{mode:0o700});
  for (const file of files) {
    const target = path.join(frozenPath,file.path);
    fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
    fs.writeFileSync(target,file.bytes,{flag:'wx',mode:0o400});
  }
  const inputPath = path.join(frozenPath,'workflow-run-input.json');
  fs.writeFileSync(inputPath,JSON.stringify({task_id:taskId,run_id:runId,deadline_ms:deadlineMs,input:inputValue}),{flag:'wx',mode:0o400});
  const paths={workspace,outputPath:path.join(directory,'final-message.txt'),
    transcriptPath:path.join(directory,'native.jsonl'),stderrPath:path.join(directory,'stderr.log'),
    sessionHome:path.join(directory,'session-auth')};
  const workflowSkillPath=path.join(frozenPath,workflowSkill.path);
  const activityFiles=activities.map(({key,skill})=>({key,skillPath:path.join(frozenPath,skill.path)}));
  const prompt=launchPrompt(workflowSkillPath,activityFiles,inputPath,tools);
  // app-server has no --ignore-user-config. Isolate its runtime home from unknown plugins and configuration.
  fs.mkdirSync(paths.sessionHome,{mode:0o700});
  try {
    const authPath=path.join(auth.auth.home,'auth.json');
    const authFd=fs.openSync(authPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const stat=fs.fstatSync(authFd);
      requireCondition(stat.isFile() && stat.uid===process.getuid() && (stat.mode&0o777)===0o600
        && stat.size<=65536,'codex_auth_unavailable');
      fs.writeFileSync(path.join(paths.sessionHome,'auth.json'),fs.readFileSync(authFd),{flag:'wx',mode:0o600});
    } finally { fs.closeSync(authFd); }
    const notifications=[];
    const collect = event => {
      if (event.method==='turn/completed' || (event.method==='item/completed'
        && ['subAgentActivity','commandExecution'].includes(event.params?.item?.type))) notifications.push(structuredClone(event));
      onEvent?.(event);
    };
    const toolBinding=tools?{...tools,workflowSkillPath,
      activities:activityFiles.map((activity,index)=>({...activity,tools:tools.activities[index].tools}))}:undefined;
    const result=await invoke({command:codex.command,auth:auth.auth,deadlineMs,signal,toolAuthority:toolBinding},paths,
      launchArgs(codex,auth,frozenPath,paths.sessionHome,tools),prompt,collect,spawnProcess);
    const delegation=verifyNativeWorkflowDelegation({rootThreadId:result.parentThreadId,rootTurnId:result.parentTurnId,
      workflowSkillPath,activities:activityFiles,notifications});
    return {...result,workflowSkillPath,activities:activityFiles,delegation};
  } finally {
    fs.rmSync(paths.sessionHome,{recursive:true,force:true});
  }
}
