import {runOpenAIAgent,runOpenAIAgentWithSkill} from '../lib/openai-agents-client.js';
import {AGENTS_CLEANUP_BUDGET_MS} from '../lib/openai-agents-cleanup.js';
import {projectModelInput} from './commander-decision.js';
import {projectWorkflowAgentInput} from '../../scripts/commander-workflow/codex-workflow-parent.mjs';

// Decisions remain untrusted until parseCommanderDecision validates the frozen contract.
export function createAgentsCommander({apiKey,model,manifestPath,ledger,workflowSkill,invoke=workflowSkill===undefined?runOpenAIAgent:runOpenAIAgentWithSkill}) {
 if(typeof apiKey!=='string'||!apiKey.trim()||typeof model!=='string'||!/^[A-Za-z0-9._-]{1,100}$/.test(model))throw Error('agents_commander_config_invalid');
 return async(request,{timeoutMs,signal}={})=>{
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<3)throw Error('agents_commander_timeout');
  const input=projectWorkflowAgentInput({...request,input:projectModelInput(request.input,{sourceFile:manifestPath,sourceField:'run.input.verification.runtime_sha256'})});
  const prompt=JSON.stringify({instruction:(workflowSkill===undefined?'':'读取并执行 Workflow SKILL.md，按合同派发子 Activity，由 Worker 加载子 Skill。')+'你是 Workflow Commander。只从 allowed_actions 中选择动作，严格遵守冻结合同及独立验收结果。只返回一个 JSON，精确复制 protocol、run_id、definition_sha256、sequence、state_sha256，包含 action、简短 reason；仅 dispatch 时包含 activity_key。证据不足选择 pause。',request:input});
  const call=ledger?.beginCall({role:'commander',decision_sequence:request.sequence,provider:'openai_agents',model,auth_mode:'api'});
  let success=false;
  try{
   const now=Date.now(),reserve=Math.min(AGENTS_CLEANUP_BUDGET_MS,Math.floor(timeoutMs/3));
   const result=await invoke({apiKey,model,prompt,timeoutMs:timeoutMs-reserve,cleanupDeadlineMs:now+timeoutMs,signal},
    ...(workflowSkill===undefined?[]:[{name:'workflow',files:[{path:'SKILL.md',content:workflowSkill}]}]));
   if(result.cleanupStatus!=='deleted')throw Error('agents_commander_cleanup_unconfirmed');
   let decision;try{decision=JSON.parse(result.text);}catch{throw Error('agents_commander_decision_invalid');}
   if(!decision||typeof decision!=='object'||Array.isArray(decision))throw Error('agents_commander_decision_invalid');
   success=true;return decision;
  }finally{
   if(call)ledger.finishCall(call.call_id,{status:success?'completed':'unknown',dispatch_status:success?'dispatched':'unknown',usage:null});
  }
 };
}
