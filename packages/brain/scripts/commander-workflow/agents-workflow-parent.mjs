import {createHash} from 'node:crypto';
import {normalizeRunReview} from '../../src/workflow-foundation/run-report.js';
import fs from 'node:fs';
import path from 'node:path';
import {TextDecoder} from 'node:util';
import {frozenFile,projectWorkflowAgentInput} from './codex-workflow-parent.mjs';
import {runOpenAIAgentWithSkill} from '../../src/lib/openai-agents-client.js';
import {validWorkflowResult} from '../../src/workflow-foundation/workflow-result.js';

const decode = new TextDecoder('utf-8', {fatal:true});
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function runAgentsWorkflowParent({sourceDir,runDir,run,workflowSkill,supportFiles=[],input,deadlineMs,cleanupDeadlineMs=deadlineMs,apiKey,model,signal,workerTool}, {invoke=runOpenAIAgentWithSkill}={}) {
  if (!uuid.test(run?.task_id ?? '') || !uuid.test(run?.run_id ?? '') || !Number.isSafeInteger(deadlineMs)
    || deadlineMs <= Date.now() || !Number.isSafeInteger(cleanupDeadlineMs) || cleanupDeadlineMs < deadlineMs
    || !Array.isArray(supportFiles) || supportFiles.length > 49) throw Error('agents_parent_request_invalid');
  if (signal?.aborted) throw Error('agents_parent_aborted');
  if (!path.isAbsolute(sourceDir) || !path.isAbsolute(runDir)) throw Error('agents_parent_directory_invalid');
  const stat=fs.lstatSync(runDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid!==process.getuid() || (stat.mode&0o077)!==0) throw Error('agents_parent_directory_invalid');
  const source=fs.realpathSync(sourceDir), root=fs.realpathSync(runDir);
  const references=[workflowSkill,...supportFiles];
  if (new Set(references.map(item=>item?.path)).size!==references.length || supportFiles.some(item=>item?.path==='SKILL.md')) throw Error('agents_parent_skill_invalid');
  const files=references.map(reference=>({path:reference.path,content:decode.decode(frozenFile(source,reference))}));
  if(workflowSkill.path!=='SKILL.md')files.unshift({path:'SKILL.md',content:`---\nname: workflow\ndescription: 执行冻结的工作流技能\n---\n读取并执行 ${JSON.stringify(workflowSkill.path)}；其中相对路径以该文件所在目录为准。`});
  if(files.length>50)throw Error('agents_parent_skill_invalid');
  const {run_insights,...taskInput}=projectWorkflowAgentInput(input);
  const [, ...reviewPolicy]=JSON.parse(fs.readFileSync(new URL('./run-review-policy.json',import.meta.url),'utf8'));
  const prompt=JSON.stringify({task_id:run.task_id,run_id:run.run_id,input:taskInput,contract:run.contract,run_insights,reviewPolicy,
    instruction:'加载并执行 SKILL.md。最终只输出一个 JSON，严格使用以下字段：task_id、run_id、status、summary、evidence、deliveries、run_review。run_review 按 reviewPolicy 提交独立复盘，无法复盘时填 null，不改变业务交付。status 为 completed、failed 或 needs_review；summary 为简短文字；evidence 是包含 {ref: 证据引用} 的数组；deliveries 是包含 {activity_key: 活动键, outputs: 该活动实际交件对象} 的数组。仅在全部活动确有交件且有证据时标 completed，缺少证据时标 needs_review。不得编造证据。task_id 和 run_id 必须与输入一致。'});
  if (signal?.aborted) throw Error('agents_parent_aborted');
  if (deadlineMs <= Date.now()) throw Error('agents_parent_deadline');
  const directory=path.join(root,'workflow-agent');
  try { fs.mkdirSync(directory,{mode:0o700}); } catch (error) { if(error.code==='EEXIST')throw Error('agents_parent_already_started'); throw error; }
  const started_at=new Date().toISOString();
  const response=await invoke({apiKey,model,prompt,timeoutMs:deadlineMs-Date.now(),cleanupDeadlineMs,signal,...(workerTool?{workerTool}:{})},{name:'workflow',files});
  if (response?.cleanupStatus!=='deleted') throw Error('agents_parent_cleanup_unconfirmed');
  if (signal?.aborted) throw Error('agents_parent_aborted');
  let receipt;
  try { receipt=JSON.parse(response.text); } catch { throw Error('agents_parent_receipt_invalid'); }
  const run_review=normalizeRunReview(receipt?.run_review,run);
  if(receipt && typeof receipt==='object')delete receipt.run_review;
  if (!validWorkflowResult(receipt,run)) throw Error('agents_parent_receipt_invalid');
  const transcript_path=path.join(directory,'api-result.json');
  fs.writeFileSync(transcript_path,JSON.stringify(receipt),{flag:'wx',mode:0o600});
  // 仅记录宿主实际观察到的会话，不持久化上游标识，也不从模型正文采信用量。
  const sessions=typeof response.sessionId==='string' && response.sessionId ? [{
    thread_id:'api:'+createHash('sha256').update(response.sessionId).digest('hex'),
    activity_id:null,started_at,ended_at:new Date().toISOString(),model,status:'completed',
  }]:[];
  return {exit_code:0,transcript_path,workflow_result:receipt,
    ...(run_review?{run_review}:{}),...(sessions.length?{agent_sessions:sessions}:{})};
}
