import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDelegatedActivityDelivery} from '../delegated-activity-delivery.mjs';

function fixture({deny=false}={}) {
  const run={
    task_id:randomUUID(),run_id:randomUUID(),definition_sha256:'a'.repeat(64),
    input:{run_tag:'fixture',requested:41},deadline_ms:Date.now()+10000,
    contract:{workflow:'fixture',goal:'通过独立读回获取交付物',
      activities:['first','second'].map((key,index)=>({
        key,order:index+1,budget:{max_duration_s:5,heartbeat_s:1},
        failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:[]}},
        runtime:{phase:'source',executor_kind:'agent',protocol:'json-stdio-v1',entry:'fixture.mjs',
          ...(index?{input:{run_tag:'$input.run_tag',prior:'$.verified'}}:{})},
      })),
    },
  };
  const verified=[];
  const delivery=createDelegatedActivityDelivery({
    run,
    checkActivity:async(_a,_v,{phase})=>({verdict:phase==='end'&&deny?'fail':'pass'}),
    verifyProposal:async(activity,input,proposal,options)=>{
      verified.push({activity:activity.key,input,proposal,options});
      return {schema_version:1,run_tag:input.run_tag,status:'completed',outputs:{verified:42},
        execution_stopped:true,metrics:{},evidence:['fixture-readback']};
    },
  });
  const call=(activityKey,tool,args={},extra={})=>delivery.executeAuthorizedTool({
    status:'authorized',activityKey,threadId:'child-'+activityKey,turnId:'turn-'+activityKey,callId:randomUUID(),
    tool,arguments:args,...extra,
  });
  return {delivery,call,verified,run};
}

test('子 Agent 领取冻结输入，交件经独立核验才进入下一项输入',async()=>{
  const {delivery,call,verified,run}=fixture();
  assert.equal((await call('second','activity_input')).success,false);
  const first=await call('first','activity_input');
  assert.equal(first.structuredContent.input.requested,41);
  assert.equal(first.structuredContent.identity.run_id,run.run_id);
  assert.equal((await call('first','activity_deliver',{proposal:{outputs:{verified:99}}},{threadId:'other-child'})).success,false);
  assert.equal((await call('second','activity_input')).success,false);
  const submitted=await call('first','activity_deliver',{proposal:{outputs:{verified:99}}});
  assert.deepEqual(submitted.structuredContent.outputs,{verified:42});
  assert.equal(verified.length,1);
  assert.equal(verified[0].options.threadId,'child-first');
  const next=await call('second','activity_input');
  assert.equal(next.structuredContent.input.prior,42);
  await call('second','activity_deliver',{proposal:{outputs:{}}});
  assert.equal((await delivery.close()).receipts.length,2);
});

test('验收不通过或子 Agent 没有交件时保留证据且不会给下一项输入',async()=>{
  const {delivery,call}=fixture({deny:true});
  await call('first','activity_input');
  assert.equal((await call('first','activity_deliver',{proposal:{outputs:{}}})).success,false);
  assert.equal((await call('second','activity_input')).success,false);
  const result=await delivery.close();
  assert.equal(result.receipts.length,1);
  assert.equal(result.receipts[0].status,'needs_review');

  const missing=fixture();
  await missing.call('first','activity_input');
  assert.equal((await missing.delivery.close()).receipts.length,1);
  assert.equal(missing.verified.length,0);
});
