import {actionIdentity,canonical} from '../../src/orchestrator/commander-decision.js';
import {runSingleActivity} from '../../src/orchestrator/activity-runtime.js';
import {activityRoute,activityStatus} from '../../src/orchestrator/activity-judgment.js';
import {acceptsFoundationActivity} from '../../src/workflow-foundation/receipts.js';

const inputTool='activity_input';
const deliverTool='activity_deliver';
const denied=errorMessage=>({success:false,errorMessage});
const ok=structuredContent=>({success:true,structuredContent});
const record=value=>value!==null && typeof value==='object' && !Array.isArray(value);

function waitForDelivery(promise,signal) {
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(Error('workflow_activity_delivery_missing'));
    signal.addEventListener('abort',stop,{once:true});
    if(signal.aborted) stop();
    promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
  });
}

/** The native Agent chooses and runs the activity. This handles frozen input and independent readback. */
export function createDelegatedActivityDelivery({
  run,checkActivity,verifyProposal,prepareActivity,activityTools,executeActivityTool,finishActivity,cwd,signal,onEvent,
}) {
  if(typeof checkActivity!=='function'||typeof verifyProposal!=='function')
    throw Error('workflow_activity_delivery_unconfigured');
  const receipts=[];
  const controller=new AbortController();
  const lifetime=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const roster=run.contract.activities;
  const toolScopes=new Map((activityTools?.activities??[]).map(({key,tools})=>[key,new Set(tools)]));
  const extraTools=activityTools?.tools??[];
  if(extraTools.length&&(typeof executeActivityTool!=='function'||extraTools.some(({name})=>[inputTool,deliverTool].includes(name))))
    throw Error('workflow_activity_tools_unconfigured');
  let step=0,active,blocked=false,cleanupStatus;
  let context=structuredClone(run.input);

  function begin(activity,grant,transportSignal) {
    const phaseDeadline=activity.runtime.phase==='finalize'?run.cleanup_deadline_ms:run.deadline_ms;
    const deadlineMs=Math.min(phaseDeadline,Date.now()+activity.budget.max_duration_s*1000);
    if(!Number.isSafeInteger(deadlineMs)||deadlineMs<=Date.now()) return denied('workflow_activity_deadline');
    const activitySignal=AbortSignal.any([
      lifetime,AbortSignal.timeout(Math.max(1,deadlineMs-Date.now())),...(transportSignal?[transportSignal]:[]),
    ]);
    const identity=actionIdentity(run,activity.key,context);
    const ready=Promise.withResolvers(),submitted=Promise.withResolvers();
    const cell={grant,ready,submitted,identity,deadlineMs,activitySignal,deliveryStarted:false,inputIssued:false};
    active=cell;
    cell.done=runSingleActivity(run.contract,run.input,{
      activityKey:activity.key,context,deadlineMs,cwd,signal:activitySignal,onEvent,checkActivity,
      prepareInput:(_activity,input)=>({...input,action_id:identity.action_id,execution_attempt:1}),
      executeActivity:async(_activity,input)=>{
        activitySignal.throwIfAborted();
        const options={identity,signal:activitySignal,deadlineMs,threadId:grant.threadId};
        let proposal;
        try {
          const prepared=prepareActivity?await prepareActivity(activity,input,options):input;
          activitySignal.throwIfAborted();
          cell.input=input;
          cell.inputIssued=true;
          ready.resolve(ok({identity,deadline_ms:deadlineMs,input:structuredClone(prepared),contract:activity}));
          proposal=await waitForDelivery(submitted.promise,activitySignal);
        } finally {
          await Promise.allSettled([cell.runningTool]);
          await finishActivity?.(activity,input,options);
        }
        activitySignal.throwIfAborted();
        return verifyProposal(activity,input,proposal,options);
      },
    }).then(receipt=>{
      receipts.push(receipt);
      const accepted=!activitySignal.aborted && acceptsFoundationActivity(receipt,activity.key);
      if(activity.runtime.phase==='finalize') cleanupStatus=accepted?'completed':'needs_review';
      if(!accepted) {
        blocked=true;
        return denied('workflow_activity_unverified');
      }
      const attempt=receipt.activities[0].attempts[0];
      const route=activityRoute(run.contract,activity,activityStatus(attempt),attempt,true);
      if(route==='stop') {
        const finalizer=roster.findIndex(item=>item.runtime.phase==='finalize');
        step=finalizer===-1?roster.length:finalizer;
      } else if(route==='next') {
        step++;
      } else {
        blocked=true;
        return denied('workflow_activity_unverified');
      }
      context={...context,...receipt.outputs};
      return ok({outputs:receipt.outputs,evidence:receipt.evidence,status:receipt.status});
    }).catch(()=>{
      blocked=true;
      return denied('workflow_activity_unverified');
    }).finally(()=>{
      ready.resolve(denied('workflow_activity_input_unavailable'));
      active=undefined;
    });
    return ready.promise;
  }

  const empty={type:'object',properties:{},additionalProperties:false};
  return {
    tools:[
      {name:inputTool,description:'Read the frozen input for your delegated Activity',inputSchema:empty},
      {name:deliverTool,description:'Submit your Activity proposal for independent verification',
        inputSchema:{type:'object',properties:{proposal:{type:'object'}},required:['proposal'],additionalProperties:false}},
      ...extraTools,
    ],
    activities:roster.map(activity=>({key:activity.key,tools:[inputTool,deliverTool,...(toolScopes.get(activity.key)??[])]})),
    async executeAuthorizedTool(grant,{signal:transportSignal}={}) {
      if(grant?.status!=='authorized'||lifetime.aborted||blocked||roster[step]?.key!==grant.activityKey)
        return denied('workflow_activity_not_authorized');
      const args=grant.arguments;
      if(grant.tool===inputTool&&record(args)&&Object.keys(args).length===0) {
        if(active) return denied('workflow_activity_input_already_claimed');
        return begin(roster[step],grant,transportSignal);
      }
      const cell=active;
      if(!cell?.inputIssued||cell.deliveryStarted||cell.runningTool
        ||grant.threadId!==cell.grant.threadId||grant.turnId!==cell.grant.turnId||cell.activitySignal.aborted)
        return denied('workflow_activity_not_authorized');
      if(toolScopes.get(grant.activityKey)?.has(grant.tool)) {
        const options={identity:cell.identity,signal:cell.activitySignal,deadlineMs:cell.deadlineMs,threadId:grant.threadId};
        const running=Promise.resolve().then(()=>executeActivityTool(roster[step],cell.input,grant,options));
        cell.runningTool=running;
        try {return await running;}
        finally {cell.runningTool=undefined;}
      }
      if(grant.tool!==deliverTool||!record(args)||Object.keys(args).length!==1||!record(args.proposal))
        return denied('workflow_activity_delivery_invalid');
      let proposal;
      try {
        proposal=canonical(args.proposal);
        if(Buffer.byteLength(JSON.stringify(proposal))>524288) return denied('workflow_activity_delivery_invalid');
      } catch { return denied('workflow_activity_delivery_invalid'); }
      cell.deliveryStarted=true;
      cell.submitted.resolve(proposal);
      return cell.done;
    },
    async close() {
      controller.abort();
      await active?.done;
      return {receipts:structuredClone(receipts),...(cleanupStatus?{cleanup_status:cleanupStatus}:{})};
    },
  };
}
