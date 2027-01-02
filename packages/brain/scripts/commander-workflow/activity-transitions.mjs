import {activityRoute,activityStatus} from '../../src/orchestrator/activity-judgment.js';

const name='report_workflow_activity';
const actions=['start','delivered','fail'];
const statuses=['completed','done','empty','retry','partial','failed','needs_review'];
const effects=['none','unknown','confirmed'];
const fields=['id','action','status','reason_code','external_effect','execution_stopped'];
const response=(success,value)=>({success,contentItems:[{type:'inputText',text:JSON.stringify(value)}]});

function valid(args){
  return args&&actions.includes(args.action)&&Object.keys(args).every(k=>fields.includes(k))
    &&(args.status===undefined||statuses.includes(args.status))
    &&(args.external_effect===undefined||effects.includes(args.external_effect))
    &&(args.execution_stopped===undefined||typeof args.execution_stopped==='boolean')
    &&(args.reason_code===undefined||typeof args.reason_code==='string'&&args.reason_code.length<=128);
}

// The parent delegates. The runner selects the next activity and never grants a side effect.
// Reconstruct progress from the existing transcript, but only trust the verification ledger for PASS.
export function activityTransitions(contract,verification,deadlineMs){
  const steps=[...contract.activities].sort((a,b)=>a.order-b.order);
  const finalizerFrom=i=>steps.findIndex((step,n)=>n>=i&&step.runtime.phase==='finalize');
  const gates=new Map(verification.instances.map(v=>[v.after,v.key]));
  const tool={type:'function',name,description:'主线程上报活动并取得下一步。已交件默认 done，异常须如实传状态及已知副作用。',inputSchema:{
    type:'object',additionalProperties:false,required:['id','action'],properties:{
      id:{type:'string',enum:steps.map(s=>s.key)},action:{type:'string',enum:actions},
      status:{type:'string',enum:statuses},reason_code:{type:'string'},external_effect:{type:'string',enum:effects},
      execution_stopped:{type:'boolean'},
    },
  }};
  let index=0,state='ready',attempt=1,blocked=false,gate;
  const pending=()=>gate&&!verification.passed(gate);
  const cleanup=()=>steps[finalizerFrom(index)]?.key;
  function decision(){
    if(pending())return {route:'verify',instance_key:gate,cleanup:cleanup()};
    if(index===steps.length)return {route:blocked?'review':'deliver'};
    if(state==='review'||state==='unknown'||state==='running_unknown')
      return {route:'review',activity:steps[index].key,cleanup:state!=='running_unknown'&&cleanup()};
    return {route:state==='ready'?'next':'continue',next:steps[index].key};
  }
  function transition(args,replaying){
    if(!valid(args))return;
    const {id,action}=args,step=steps[index];
    if(!step)return;
    if(action==='start'){
      if(Object.keys(args).length!==2)return;
      const progress=[];
      const finalizer=finalizerFrom(index);
      const expired=!replaying&&Date.now()>=deadlineMs;
      if(expired&&cleanup()!==id)return;
      if(pending()||step.key!==id||state!=='ready'){
        // Permit only the frozen finalizer when abandoning an unresolved checkpoint.
        const abandoning=['review','unknown'].includes(state)&&index!==finalizer;
        if(!id||cleanup()!==id||!(pending()||expired&&state==='ready'||abandoning))return;
        if(state!=='ready')progress.push({id:step.key,action:'fail'});
        blocked=true;index=finalizer;attempt=1;
      }
      gate=undefined;state='active';
      progress.push({id,action});
      return {progress,decision:decision()};
    }
    if(state==='ready'||step.key!==id)return;
    const status=activityStatus({status:args.status??(action==='delivered'?'done':'failed')});
    const success=status==='done'||status==='empty';
    if(action==='fail'&&(success||status==='partial'))return;
    if(args.execution_stopped===false||state==='running_unknown'&&args.execution_stopped!==true){
      state='running_unknown';
      return {decision:decision()};
    }
    if(args.external_effect==='unknown'||['running_unknown','unknown'].includes(state)&&!args.external_effect){
      state='unknown';
      return {decision:decision()};
    }
    const route=activityRoute(contract,step,status,args,true);
    const safe=state==='active'&&['failed','retry'].includes(status)&&args.external_effect==='none'
      &&args.execution_stopped===true&&(replaying||Date.now()<deadlineMs);
    if(safe&&status==='failed'&&args.reason_code==='script_failed')return {decision:{route:'takeover',next:id}};
    if(safe&&route==='retry'&&step.runtime.retry_safe===true&&attempt<(step.runtime.max_attempts??1)
      &&step.failure?.retryable?.includes(args.reason_code)){
      // The activity remains open. A technical retry does not start another Brain activity.
      return {decision:{route:'retry',next:id,attempt:++attempt}};
    }
    if(route==='stop'&&!success){
      const next=finalizerFrom(index+1);
      blocked=true;state='ready';index=next<0?steps.length:next;
      return {progress:[{id,action:'fail'}],decision:decision()};
    }
    const canContinue=route==='next'&&(status==='partial'||
      status==='failed'&&args.execution_stopped===true&&args.external_effect==='none');
    if(route==='pause'||route==='retry'||(!success&&!canContinue)){
      state='review';
      return {decision:decision()};
    }
    state='ready';attempt=1;
    gate=blocked?undefined:gates.get(id);
    const next=route==='stop'||blocked?finalizerFrom(index+1):index+1;
    index=next<0?steps.length:next;
    return {progress:[{id,action}],decision:decision()};
  }
  return {tool,
    prompt:'冻结顺序 '+steps.map(s=>s.key).join('、')+'。主线程派发前调 '+name+'({id,action:"start"})，收到交件调 delivered，失败调 fail。按返回的 next 直接派发，无需逐步审批。子线程名使用活动键，重建追加 __retry_2 等。脚本失效时报告 fail、status=failed、reason_code=script_failed。技术异常按合同报告状态和原因。确认执行已停止且无副作用时才报 execution_stopped=true、external_effect=none。retry 仅限同一步同一动作，takeover 交原子线程接管，均不再报 start。review 时原步只查证并重交或停止，未决不重放。verify 时派独立核验，主线程收到核验工具 PASS 后以启动下一步或最终交付确认放行。失败由主线程补证、退修后重新核验或停止，未通过只可安全收尾并报告待核。',
    canVerify:key=>gate===key||verification.passed(key),
    observedStart:key=>state!=='ready'&&steps[index]?.key===key,
    report(parent,params,record,report){
      if(!parent||params.threadId!==parent||params.namespace!=null||params.tool!==name)return response(false,{route:'parent_only'});
      const result=transition(params.arguments,false);
      if(!result)return response(false,decision());
      const input=params.arguments;
      const settled=input.execution_stopped===true&&input.external_effect==='none'
        &&result.progress?.some(event=>event.id===input.id&&event.action==='fail');
      record({type:'activity.transition',thread_id:parent,input,...(settled?{settled:true}:{})});
      result.progress?.forEach(report);
      return response(true,result.decision);
    },
    restore(input){
      if(!transition(input,true))throw Error('workflow_recovery_transition_invalid');
    },
    requireComplete(){
      if(state!=='ready'||blocked||pending()||index!==steps.length)throw Error('workflow_parent_activity_incomplete');
    }
  };
}
