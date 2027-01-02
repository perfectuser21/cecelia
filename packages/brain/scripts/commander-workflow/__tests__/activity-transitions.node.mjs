import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {runCodexWorkflowParent} from '../codex-workflow-parent.mjs';
import {fixture,nativeFixture} from './app-server-fixture.mjs';

test('托管主线程通过 Runner 取下一步，验证失败可补证，确认后再派发，Brain 只收真实进度',async t=>{
  const launch=fixture(t),events=[];
  launch.activityKeys=['receive','review','archive'];
  launch.contract={activities:launch.activityKeys.map(key=>({key,runtime:{phase:'source'}}))};
  const instances=[{key:'check',after:'review',scope:['receive','review']}];
  let calls=0;
  launch.verification={instances,mode:'managed',attach(){},passed:()=>calls===2,
    async call(){if(++calls===1)throw Error('missing');return {instance_key:'check',verdict:'PASS'};},
    requireComplete(){assert.equal(calls,2);}};
  launch.onActivityProgress=event=>events.push(event);
  const action=`
    const tools=JSON.parse(fs.readFileSync('requests.jsonl','utf8').split('\\n').find(s=>s.includes('thread/start'))).params.dynamicTools;
    if(!tools.some(t=>t.name==='report_workflow_activity'))return finishTurn();
    const steps=[
      ['receive','start'],['receive','delivered'],['archive','start'],['review','start'],
      ['review','delivered'],['archive','start'],['verify'],['archive','start'],['verify'],
      ['archive','start'],['archive','delivered']
    ];
    const next=()=>{
      if(!steps.length)return finishTurn();
      const [id,action]=steps.shift(),verify=id==='verify';
      send({method:'item/tool/call',id:'route',params:{threadId,turnId,callId:require('node:crypto').randomUUID(),
        tool:verify?'verify_workflow_instance':'report_workflow_activity',
        arguments:verify?{instance_key:'check'}:{id,action}}});
    };
    globalThis.follow=next;
    next();
  `;
  const native=nativeFixture(action);
  await runCodexWorkflowParent(launch,native);
  const rows=fs.readFileSync(path.join(native.invocations[0].options.cwd,'requests.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const replies=rows.filter(r=>r.id==='route').map(r=>r.result);
  assert.deepEqual(replies.map(r=>r.success),[true,true,false,true,true,false,false,false,true,true,true]);
  assert.equal(JSON.parse(replies[1].contentItems[0].text).next,'review');
  assert.equal(JSON.parse(replies[4].contentItems[0].text).instance_key,'check');
  assert.deepEqual(events,launch.activityKeys.flatMap(id=>[{id,action:'start'},{id,action:'delivered'}]));
});

test('恢复时只消除已确认结束的可选失败，未知或仍待重试的活动继续阻断',async()=>{
  const {pendingTools}=await import('../native-recovery.mjs');
  const {activityTransitions}=await import('../activity-transitions.mjs');
  for(const [route,effect,settled] of [['next','none',true],['next','unknown',false],['retry','none',false]]){
    const runtime={phase:'source',retry_safe:true,max_attempts:2,on_status:{failed:route,needs_review:'pause'}};
    const activities=[{key:'optional',runtime,failure:{retryable:['timeout']}},{key:'work',runtime}];
    const flow=activityTransitions({activities},{instances:[]},Infinity);
    const tracker=pendingTools();
    const send=fields=>flow.report('parent',{threadId:'parent',tool:flow.tool.name,arguments:{id:'optional',...fields}},
      event=>tracker.observe(event),entry=>tracker.observe({type:'activity.progress',...entry}));
    send({action:'start'});
    send({action:'fail',reason_code:'timeout',external_effect:effect,execution_stopped:true});
    if(settled)tracker.check();
    else assert.throws(()=>tracker.check(),/tool_pending/);
  }
});
