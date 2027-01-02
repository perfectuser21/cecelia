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
