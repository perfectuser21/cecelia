import {projectWorkflowAgentInput,runCodexWorkflowParent} from './codex-workflow-parent.mjs';
import {createDelegatedActivityDelivery} from './delegated-activity-delivery.mjs';

export function createDelegatedWorkflowExecutor({profile,runDirectory,runtime,verifySource,signal}) {
  if(typeof runtime.prepareDelegatedActivity!=='function'||typeof runtime.verifyDelegatedProposal!=='function')
    throw Error('commander_workflow_agent_activity_delivery_unavailable');
  const pin=file=>({path:file,sha256:profile.files[file]});
  const workflowSkill=pin(profile.workflow_agent.workflow_skill);
  const supportFiles=(profile.workflow_agent.support_files??[]).map(pin);
  const codex={command:profile.commander.codexBin,command_sha256:profile.commander.codexBinSha256};
  return async (run,{deadlineMs})=>{
    await verifySource();
    if(run.contract.activities.some(activity=>
      (activity.acceptance?.document?.required_host_tools?.length
        ||profile.skill_runtime.activities[activity.key]?.capability_kinds?.length
        ||profile.skill_runtime.activities[activity.key]?.native_adb)
      &&runtime.supportsDelegatedActivity?.(activity)!==true))
      throw Error('commander_workflow_agent_activity_authority_unavailable');
    const activities=run.contract.activities.map(activity=>({
      key:activity.key,skill:pin(profile.skill_runtime.activities[activity.key].skill),
    }));
    const delivery=createDelegatedActivityDelivery({
      run,signal,cwd:profile.cwd,checkActivity:runtime.checkActivity,onEvent:runtime.onEvent,
      prepareActivity:async (...args)=>projectWorkflowAgentInput(await runtime.prepareDelegatedActivity(...args)),
      verifyProposal:runtime.verifyDelegatedProposal,
      activityTools:runtime.delegatedActivityTools,
      executeActivityTool:runtime.executeDelegatedActivityTool,
      finishActivity:runtime.finishDelegatedActivity,
    });
    let native,result;
    try {
      native=await runCodexWorkflowParent({
        codex,codexAuth:profile.codex_auth,sourceDir:profile.cwd,runDir:runDirectory,
        taskId:run.task_id,runId:run.run_id,workflowSkill,activities,supportFiles,deadlineMs,signal,input:run.input,
        toolAuthority:{namespace:'workflow_activity',description:'Read activity input and submit independently verified delivery',...delivery},
      });
      await verifySource();
    } finally {
      result=await delivery.close();
    }
    return {...result,native_delegation:native.delegation};
  };
}
