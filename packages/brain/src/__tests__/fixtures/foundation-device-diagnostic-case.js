import {it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {foundationHttpFixture} from './workflow-foundation-http.js';
import {prepareFoundationJob} from '../../../scripts/commander-workflow/foundation-worker-bundle.mjs';
import {reconcileFoundationTask} from '../../workflow-foundation/reconcile.js';

it('对账把受管预检宿主诊断独立落到原任务，保留原受阻码与失败 Run',async()=>{
 const fixture=await foundationHttpFixture();
 try{
 const {registration,release}=await fixture.publish();
 const {body:{task}}=await fixture.request('/workflow-foundation/tasks',{workflow_id:registration.workflow_id,
  release_id:release.id,input:{label:'隔离诊断归账'},idempotency_key:randomUUID()});
 const machine_id='fixture-host';
 const {body:{job}}=await fixture.request('/workflow-foundation/claim',{machine_id,task_id:task.id});
 const {readyBody}=prepareFoundationJob(job,{machine_id,state_root:fixture.stateRoot,bundle_root:fixture.bundleRoot});
 const {body:{run}}=await fixture.request(`/workflow-foundation/tasks/${task.id}/ready`,readyBody);
 const diagnostic={code:'device_preflight_reconnect_failed',activity_key:run.contract.activities[0].key,
   action_id:'a'.repeat(64),receipt_sha256:'b'.repeat(64)};
 const observation={workflowID:'commander-foundation:'+run.run_id,applicationVersion:run.runtime_revision,status:'SUCCESS',input:[run],
   output:{task_id:task.id,run_id:run.run_id,status:'needs_review',business_pass:false,reason:'commander_activity_unverified',diagnostic}};
 await reconcileFoundationTask(fixture.pool,task.id,{machine_id,run_id:run.run_id},{readWorkflow:async()=>observation});
 const {rows:[stored]}=await fixture.pool.query('SELECT status,blocked_reason,blocked_detail,result FROM tasks WHERE id=$1',[task.id]);
 expect(stored).toMatchObject({status:'blocked',blocked_reason:'foundation_needs_review',blocked_detail:{run_id:run.run_id,reason:'commander_activity_unverified',diagnostic},
   result:{foundation_result:{diagnostic,business_pass:false},foundation_reconciliation:{run_id:run.run_id,status:'blocked'}}});
 const {rows:[ledger]}=await fixture.pool.query('SELECT status,ended_at FROM task_runs WHERE run_id=$1',[run.run_id]);
 expect(ledger.status).toBe('failed');expect(ledger.ended_at).toBeTruthy();
 }finally{await fixture.close();}
},30000);
