import express from 'express';
import request from 'supertest';
import {expect} from 'vitest';
import {setTimeout as delay} from 'node:timers/promises';
import {registerTaskReadRoutes} from '../../routes/task-read-routes.js';
import {MACHINE_CAPACITY_LOCK_SQL, MACHINE_CAPACITY_TRY_LOCK_SQL} from '../../orchestrator/attempt-machine-capacity.js';
import {readManagedPrShippingReadiness} from '../../lib/managed-pr-shipping-readiness.js';
import {verifyManagedPrMerge} from '../../lib/managed-pr-merge-github.js';
import {mergeManagedPr} from '../../lib/managed-pr-merge.js';

export async function checkMergeCapacity({pool,input,net,shippingOptions}) {
 const app=express(),task='/'+input.task_id,run=input.run_id;
 registerTaskReadRoutes(app,pool,{managedPrShippingOptions:shippingOptions,managedPrReviewOptions:shippingOptions});
 const monitor=async()=> (await request(app).get(task)).body.managed_delivery.execution_authority;
 const read=path=>request(app).get(task+'/'+path).query({run_id:run}).then(r=>r.status);
 const options={githubOptions:{tokenFn:net.tokenFn,fetchFn:net.fetchFn},readinessOptions:shippingOptions};
 const observed=[],waiting=[],machine=['us-mac-m4'];
 const check=async()=>{
  observed.push(await monitor());
  const lock=await pool.query(MACHINE_CAPACITY_TRY_LOCK_SQL,machine);
  expect(lock.rows[0].acquired).toBe(false);
 };
 let writer,queuedStatus;
 const result=await mergeManagedPr({pool,input},{...options,
  readiness:async(...args)=>{
   const ready=await readManagedPrShippingReadiness(...args);
   // 独验审批、原单行锁继续由合并事务持有，外部读取可等待或拒绝，不得阻塞心跳。
   waiting.push(read('managed-pr-shipping-readiness'),read('managed-pr-review-completion'));
   await delay(40);
   await check();
   return ready;
  },
  verify:async(...args)=>{
   const verified=await verifyManagedPrMerge(...args);
   await check();
   // 排在新探针前的真正写者不可被后来读者持续挤占。
   const client=await pool.connect();
   writer=client.query(MACHINE_CAPACITY_LOCK_SQL,machine).finally(()=>client.release());
   for(let attempt=0;attempt<50;attempt++) {
    const locks=await pool.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted",[client.processID]);
    if(locks.rowCount)break;
    await delay(10);
   }
   queuedStatus=await monitor();
   return verified;
  }});
 await Promise.all([...waiting,writer]);
 expect(observed.map(a=>a.state)).toEqual(['observed_running','observed_running','observed_running']);
 for(const authority of observed)expect(authority).toMatchObject({run_id:run,claimer:input.claimer,claim_epoch:input.claim_epoch});
 expect(queuedStatus?.state).toBe('unconfirmed');
 expect(result.status).toBe('verified');
 await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_pr_merge_reserved','managed_pr_merge_verified')",[input.task_id]);
 net.state.merged=false;
 const puts=net.state.puts;
 let phase=0,elapsed=0;
 const clock=()=>Date.now()+elapsed;
 const expired=await mergeManagedPr({pool,input},{...options,now:clock,
  readiness:async(...args)=>{
   const ready=await readManagedPrShippingReadiness(...args);
   if(++phase===2) {
    const readCapability=(await import('../../lib/managed-pr-candidate-write.js')).readManagedPrCandidateCapability;
    args[3].readCapability=async(...params)=>{elapsed=16000;return readCapability(...params);};
   }
   return ready;
  }});
 expect(expired.status).toBe('pending');
 expect(net.state.puts).toBe(puts);
 await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved'",[input.task_id]);
}
