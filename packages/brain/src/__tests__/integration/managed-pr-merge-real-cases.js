import {createHash} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {expect} from 'vitest';

export async function checkRealMergeAction({pool,f,run,remote,net,ready,shippingOptions,review}) {
 const intent={schema_version:'managed-pr-merge-intent/v1',task_id:f.input.task_id,run_id:run,claimed_by:f.input.claimer,claim_epoch:f.input.claim_epoch,
  repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,main_sha:remote.main,candidate_sha256:ready.candidate_sha256};
 const intent_json=JSON.stringify(intent)+'\n',intent_sha256=createHash('sha256').update(intent_json).digest('hex');
 const input={...f.input,run_id:run,report:JSON.stringify({schema_version:'managed-pr-merge-approval/v1',verdict:'APPROVED',approved_by:f.input.authority_claimer,independent_review:review,intent_json,intent_sha256})};
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const priorToken=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='isolated-test-internal-token';
 const router=createCodingMergeGateRouter({pool,managedPrMergeOptions:{githubOptions:{tokenFn:net.tokenFn,fetchFn:net.fetchFn},readinessOptions:shippingOptions,timeoutMs:3000}});
 const app=express();app.use(express.json());app.use(router);
 const post=()=>request(app).post('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').send(input);
 try {
  expect((await request(app).post('/managed-pr-merge').send(input)).status).toBe(401);
  const absent=await request(app).get('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').query({task_id:f.input.task_id,run_id:run});
  expect(absent.status).toBe(404);expect(absent.body.status).toBe('not_found');expect(net.state.puts).toBe(0);
  for(const change of [{service_tier:undefined,thread_settings_sha256:undefined},{thread_settings_sha256:'a'.repeat(64)},{turn_context_sha256:'1'.repeat(64)},{effort:'medium'},{model:'gpt-6.1-sol'},{thread_id:review.parent_thread_id,parent_thread_id:review.thread_id}]) {
   const forged={...input,report:JSON.stringify({...JSON.parse(input.report),independent_review:{...review,...change}})};
   const denied=await request(app).post('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').send(forged);
   expect(denied.status,JSON.stringify(change)).toBe(409);
   expect(net.state.puts).toBe(0);
  }
  const wrong={...input,authority_epoch:'2000-01-01T00:00:00.000001Z'};
  expect((await request(app).post('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').send(wrong)).status).toBe(409);
  expect(net.state.puts).toBe(0);
  const {recordProjectionCommand}=await import('../../projection/commands.js');
  await recordProjectionCommand(pool,{target:'notion',externalId:`merge-prior-stop-${run}`,entityId:f.input.task_id,commandType:'cancel_requested'});
  expect((await post()).status).toBe(409);expect(net.state.puts).toBe(0);
  await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[f.input.task_id]);
  net.state.putMode='timeout';let signal;const started=new Promise(resolve=>{signal=resolve;});net.state.putEntered=signal;
  const pending=post().then(x=>x);const reached=await Promise.race([started.then(()=>true),pending]);
  expect(reached===true,JSON.stringify(reached?.body)).toBe(true);
  let stopDone=false;const stopping=recordProjectionCommand(pool,{target:'notion',externalId:`merge-stop-${run}`,entityId:f.input.task_id,commandType:'cancel_requested'}).then(value=>{stopDone=true;return value;});
  let waiting=false;for(let i=0;i<50&&!waiting;i++) {const r=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");waiting=r.rowCount>0;if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));}
  expect(waiting).toBe(true);expect(stopDone).toBe(false);const timed=await pending;expect(timed.status,JSON.stringify(timed.body)).toBe(202);expect(timed.body.status).toBe('pending');await stopping;expect(stopDone).toBe(true);
  expect(net.state.puts).toBe(1);
  await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[f.input.task_id]);
  const replay=await post();expect(replay.status,JSON.stringify(replay.body)).toBe(202);expect(net.state.puts).toBe(1);
  const status=await request(app).get('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').query({task_id:f.input.task_id,run_id:run});
  expect(status.body).toMatchObject({status:'pending',action_id:timed.body.action_id});
  expect(net.state.merged).toBe(true); // GitHub may have landed even though the response was lost.
  const event=(await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved'",[f.input.task_id])).rows[0];
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{head_sha}',to_jsonb(repeat('1',40))) WHERE id=$1",[event.id]);
  expect((await request(app).get('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').query({task_id:f.input.task_id,run_id:run})).status).toBe(409);
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,event.payload]);expect(net.state.puts).toBe(1);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_pr_merge_reserved','managed_pr_merge_verified')",[f.input.task_id]);
  net.state.putMode='success';net.state.putEntered=null;net.state.merged=false;
  const {checkMergeCapacity}=await import('./managed-pr-merge-capacity-cases.js');
  await checkMergeCapacity({pool,input,net,shippingOptions});
  const success=await post();expect(success.status,JSON.stringify(success.body)).toBe(200);
  expect(success.body).toMatchObject({status:'verified',merge_sha:'f'.repeat(40)});expect(net.state.puts).toBe(3);
  expect((await post()).body).toMatchObject({status:'verified',action_id:success.body.action_id});expect(net.state.puts).toBe(3);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_pr_merge_reserved','managed_pr_merge_verified')",[f.input.task_id]);
  net.state.merged=false;
  const {readManagedPrShippingReadiness}=await import('../../lib/managed-pr-shipping-readiness.js');
  const originalNow=Date.now.bind(Date);let elapsed=0,calls=0;
  const slow=createCodingMergeGateRouter({pool,managedPrMergeOptions:{githubOptions:{tokenFn:net.tokenFn,fetchFn:net.fetchFn},readinessOptions:shippingOptions,now:()=>originalNow()+elapsed,
    readiness:async(...args)=>{elapsed+=16000;calls++;return readManagedPrShippingReadiness(...args);}}});
   const slowApp=express();slowApp.use(express.json(),slow);
   const response=await request(slowApp).post('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').send(input);
   expect(response.status,JSON.stringify(response.body)).toBe(200);expect(response.body.status).toBe('verified');
   expect(calls).toBe(2);expect(elapsed).toBeGreaterThan(30000);expect(net.state.puts).toBe(4);
   await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_pr_merge_reserved','managed_pr_merge_verified')",[f.input.task_id]);
   net.state.merged=false;elapsed=0;
   const expiredRouter=createCodingMergeGateRouter({pool,managedPrMergeOptions:{githubOptions:{tokenFn:net.tokenFn,fetchFn:net.fetchFn},readinessOptions:shippingOptions,now:()=>originalNow()+elapsed,
    readiness:async(...args)=>{elapsed+=46000;return readManagedPrShippingReadiness(...args);}}});
   const expiredApp=express();expiredApp.use(express.json(),expiredRouter);
   const expired=await request(expiredApp).post('/managed-pr-merge').set('Authorization','Bearer isolated-test-internal-token').send(input);
   expect(expired.status,JSON.stringify(expired.body)).toBe(202);expect(expired.body.status).toBe('pending');expect(net.state.puts).toBe(4);
   await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_pr_merge_reserved','managed_pr_merge_verified')",[f.input.task_id]);
   const landed=await post();expect(landed.body).toMatchObject({status:'verified',merge_sha:success.body.merge_sha});
   return landed.body.merge_sha;
 } finally {
  net.state.merged=false;net.state.putMode='success';net.state.putEntered=null;
  if(priorToken===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=priorToken;
 }
}
