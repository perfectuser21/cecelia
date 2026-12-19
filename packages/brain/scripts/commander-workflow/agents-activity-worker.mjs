import { runOpenAIAgentWithSkill } from '../../src/lib/openai-agents-client.js';
import { AGENTS_CLEANUP_BUDGET_MS } from '../../src/lib/openai-agents-cleanup.js';
import { projectWorkflowAgentInput } from './codex-workflow-parent.mjs';
import { prepareHostTools } from './skill-tools-mcp.mjs';
import { bindAgentsHostTool } from './agents-host-tool.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { connectActivityOwnerChannel } from './activity-owner-channel.mjs';

const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const cancelled = signal => { if (signal?.aborted) throw Error('agents_activity_cancelled'); };
function writeOnce(file,value){
  let fd;
  try{fd=fs.openSync(file,'wx',0o600);}catch(error){if(error.code==='EEXIST')throw Error('agents_activity_worker_already_started');throw error;}
  try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
}

export async function runAgentsActivityWorker(request, {apiKey,model,signal,assertOwner,invoke} = {}) {
  const frozen=request?.run?.contract?.activities?.filter(item=>item.key===request?.activity_key);
  if (!request || typeof assertOwner!=='function' || request.tool_isolation!=='registered_only'
      || !path.isAbsolute(request.work_dir??'') || !request.host_tools || request.native_adb!==undefined
      || !Array.isArray(frozen) || frozen.length!==1 || !isDeepStrictEqual(frozen[0],request.activity_contract)
      || request.host_tools.deadline_ms!==request.deadline_ms) {
    throw Error('agents_activity_worker_binding_invalid');
  }
  const work=fs.realpathSync(request.work_dir), stat=fs.lstatSync(request.work_dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid!==process.getuid() || (stat.mode&0o077)!==0) {
    throw Error('agents_activity_worker_binding_invalid');
  }
  cancelled(signal);await assertOwner();cancelled(signal);
  // Project before writing: credentials and arbitrary secrets are never materialized here.
  const input=projectWorkflowAgentInput({identity:request.identity,activity_key:request.activity_key,
    activity_contract:request.activity_contract,context:request.context});
  const inputFile=path.join(work,'activity-input.json');
  writeOnce(inputFile,input);
  const cfg=request.host_tools;
  const binding=prepareHostTools({config:cfg.config,cwd:cfg.cwd,files:cfg.files,identity:request.identity,
    activityKey:request.activity_key,inputFile,directory:path.join(work,'host-tools'),deadlineMs:cfg.deadline_ms,registeredOnly:true});
  const workerTool=bindAgentsHostTool({binding,run:request.run,activity:request.activity_spec,assertOwner});
  fs.mkdirSync(binding.directory,{mode:0o700});
  if(fs.realpathSync(binding.directory)!==binding.directory)throw Error('agents_activity_worker_binding_invalid');
  writeOnce(path.join(work,'host-tools-binding.json'),binding);
  return runAgentsActivity(request,{apiKey,model,workerTool,signal,...(invoke?{invoke}:{})});
}

// A proposal only. The existing Activity runtime remains responsible for independent checks.
export async function runAgentsActivity(request, {apiKey, model, workerTool, signal, invoke = runOpenAIAgentWithSkill} = {}) {
  const identity=request?.identity, deadline=request?.deadline_ms, now=Date.now();
  if (!obj(identity) || typeof identity.task_id!=='string' || typeof identity.run_id!=='string'
      || !/^[a-f0-9]{64}$/.test(identity.action_id??'') || !/^[a-f0-9]{64}$/.test(identity.definition_sha256??'')
      || identity.activity_key!==request.activity_key || request.activity_contract?.key!==request.activity_key
      || !Number.isSafeInteger(deadline) || deadline<=now || deadline-now>86400000
      || typeof request.skill_text!=='string' || !request.skill_text.trim() || Buffer.byteLength(request.skill_text)>1024*1024
      || typeof request.tools_text!=='string' || Buffer.byteLength(request.tools_text)>1024*1024
      || typeof apiKey!=='string' || !apiKey.trim() || typeof model!=='string' || !/^[A-Za-z0-9._-]{1,100}$/.test(model)) {
    throw Error('agents_activity_identity_invalid');
  }
  cancelled(signal);
  const input=projectWorkflowAgentInput({identity,activity_key:request.activity_key,
    activity_contract:request.activity_contract,context:request.context,tools:request.tools_text});
  const prompt=JSON.stringify({ ...input, instruction:'只执行当前 Activity；冻结合同优先。只使用绑定的工具，最终输出 JSON 提案。提案须由独立检查器验收，不得伪造证据。' });
  const cleanupBudget=Math.min(AGENTS_CLEANUP_BUDGET_MS,Math.floor((deadline-now)/3));
  const response=await invoke({apiKey,model,prompt,timeoutMs:deadline-now-cleanupBudget,
    cleanupDeadlineMs:deadline,signal,...(workerTool?{workerTool}:{})},
  {name:'activity',files:[{path:'SKILL.md',content:request.skill_text}]});
  if(response?.cleanupStatus!=='deleted')throw Error('agents_activity_cleanup_unconfirmed');
  cancelled(signal);
  let proposal;
  try{proposal=JSON.parse(response.text);}catch{throw Error('agents_activity_proposal_invalid');}
  if(!obj(proposal)||Buffer.byteLength(JSON.stringify(proposal))>131072)throw Error('agents_activity_proposal_invalid');
  return {proposal};
}

async function main(){
  const apiKey=process.env.OPENAI_AGENTS_API_KEY,model=process.env.OPENAI_AGENTS_MODEL,rawOwner=process.env.FOUNDATION_ACTIVITY_OWNER;
  delete process.env.OPENAI_AGENTS_API_KEY;delete process.env.OPENAI_AGENTS_MODEL;delete process.env.FOUNDATION_ACTIVITY_OWNER;
  let bytes=0;const chunks=[];
  for await(const chunk of process.stdin){bytes+=chunk.length;if(bytes>2*1024*1024)throw Error('agents_activity_input_invalid');chunks.push(chunk);}
  let request,descriptor;try{request=JSON.parse(Buffer.concat(chunks).toString());descriptor=JSON.parse(rawOwner);}catch{throw Error('agents_activity_input_invalid');}
  const owner=await connectActivityOwnerChannel(descriptor,request.identity);
  const termination=new AbortController(),abort=()=>termination.abort();
  process.once('SIGTERM',abort);process.once('SIGINT',abort);
  try{
    const signal=AbortSignal.any([owner.signal,termination.signal]);
    const result=await runAgentsActivityWorker(request,{apiKey,model,signal,assertOwner:owner.assertOwner});
    process.stdout.write(JSON.stringify(result));
  }finally{process.removeListener('SIGTERM',abort);process.removeListener('SIGINT',abort);owner.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(()=>{process.stderr.write('agents_activity_worker_failed\n');process.exitCode=1;});
}
