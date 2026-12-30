import {randomUUID} from 'node:crypto';
import {verifyDirectorDelivery} from '../../lib/director-delivery.js';
import express from 'express';
import request from 'supertest';
import {expect} from 'vitest';
import * as reader from '../../lib/director-machine-read.js';
import {createCodingMergeGateRouter} from '../../routes/coding-merge-gate.js';
import {reconcileVerifiedMerge} from '../../lib/verified-merge-reconciliation.js';

export async function checkMachineReview(options) {
 const {pool,taskId:id,freshExit,...deps}=options,run=freshExit.receipt.run_id;
 const {rows:[{payload:r}]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_reserved' AND payload->>'run_id'=$2",[id,run]);
 const {rows:[{payload:verified}]}=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_merge_verified' AND payload->>'action_id'=$2",[id,r.action_id]);
 const managed_recovery={claimer:r.claimed_by,claim_epoch:r.claim_epoch,run_id:run,head_sha:r.head_sha};
 const prior=process.env.CECELIA_INTERNAL_TOKEN,token='isolated-machine-result-test-token';
 process.env.CECELIA_INTERNAL_TOKEN=token;
 const app=express();app.use(express.json(),createCodingMergeGateRouter({pool,reconcileMerge:args=>reconcileVerifiedMerge({...deps,...args})}));
 const plain={task_id:id,managed_recovery};
 const post=body=>request(app).post('/reconcile').set('Authorization','Bearer '+token).send(body);
 try {
  // 走真实退出和重试预算，只替换远端机读失败与冷却时间。
  for(let i=0;i<10;i++) {
   reader.readMachineResult.mockRejectedValueOnce(Error('隔离的远端机读超时'));
   await expect(reconcileVerifiedMerge({...options,freshExit:i?undefined:freshExit})).rejects.toMatchObject({code:'DIRECTOR_MACHINE_READ_FAILED'});
   await pool.query(`UPDATE task_events SET created_at=clock_timestamp()-($3::int*interval '3 minutes')
    -CASE WHEN event_type='managed_delivery_recovery_attempt' THEN interval '10 seconds' ELSE interval '0' END
    WHERE task_id=$1 AND payload->>'attempt_id'=(SELECT payload->>'attempt_id' FROM task_events WHERE task_id=$1
      AND event_type='managed_delivery_recovery_attempt' AND payload->>'run_id'=$2 ORDER BY created_at DESC LIMIT 1)`,[id,run,10-i]);
  }
  const {rows:[attempt]}=await pool.query("SELECT payload,created_at FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_recovery_attempt' AND payload->>'run_id'=$2 ORDER BY created_at OFFSET 1 LIMIT 1",[id,run]);
  const at=offset=>new Date(attempt.created_at.getTime()+offset).toISOString();
  const review={schema_version:'managed-machine-read-review/v1',verdict:'APPROVED',approved_by:r.authority_actor,
   authority_id:r.authority_id,authority_epoch:r.authority_epoch,action_id:r.action_id,merge_sha:verified.merge_sha,
   request_sha256:r.request_sha256,intent_sha256:r.intent_sha256,intent_file_sha256:r.intent_file_sha256,
   attempt_id:attempt.payload.attempt_id,wait_started_at:at(5000),wait_ended_at:at(9000),waiting_pid:101,blocking_pid:102};
  const body={...plain,machine_read_review:review};
  const {rows:[task]}=await pool.query('SELECT *,claimed_at::text AS epoch FROM tasks WHERE id=$1',[id]);
  const {rows:[pending]}=await pool.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2',[id,run]);
  const first=await post(body);
  expect(first.body).toMatchObject({status:'completed',merge_sha:verified.merge_sha,replay:false});
  const machine=await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='director_machine_consumed'",[id]);
  expect(machine.rows).toEqual([{payload:expect.objectContaining({mode:'machine_consumer',user_read:false})}]);
  // 在隔离库还原同一退出现场，再加入与本次合并完全匹配的旧普通读取。
  await pool.query(`UPDATE tasks SET status=$2,result=$3,completed_at=$4,pr_url=$5,pr_status=$6,pr_merged_at=$7,
   claimed_by=$8,claimed_at=$9,payload=$10 WHERE id=$1`,
   [id,task.status,task.result,task.completed_at,task.pr_url,task.pr_status,task.pr_merged_at,task.claimed_by,task.epoch,task.payload]);
  await pool.query('UPDATE task_runs SET status=$3,ended_at=$4,result=$5,error_message=$6 WHERE task_id=$1 AND run_id=$2',
   [id,run,pending.status,pending.ended_at,pending.result,pending.error_message]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_machine_read_reserved','director_machine_consumed','verified_merge_reconciled')",[id]);
  const ordinary=Object.freeze({task_id:id,project_id:task.project_id,pr_number:task.result.ship_candidate.pr_number,
   head_sha:r.head_sha,merge_sha:verified.merge_sha,director_sha:verified.merge_sha,receipt_id:randomUUID(),delivered_at:new Date().toISOString()});
  const events=Object.freeze([ordinary]);
  deps.verifyDirector=(row,pr,callbacks)=>verifyDirectorDelivery(row,pr,{...callbacks,changes:async()=>true,
   observe:async()=>({version:verified.merge_sha,invocation:'e'.repeat(32),events})});
  const checkOrdinary=()=>deps.verifyDirector(task,pr,{machine:()=>{throw Error('普通验收应使用既有回执');}});
  const pr=await options.readPr();
  expect(await checkOrdinary()).toMatchObject({director_delivery:{receipt_id:ordinary.receipt_id}});
  expect((await post(plain)).body.code).toBe('VERIFIED_MERGE_MANAGED_RETRY_LIMIT');
  expect((await request(app).post('/reconcile').send(body)).status).not.toBe(200);
  for(const change of [{waiting_pid:102},{approved_by:'other'},{wait_ended_at:at(11000)},{merge_sha:'0'.repeat(40)},{request_sha256:'0'.repeat(64)}]){
   expect((await post({...plain,machine_read_review:{...review,...change}})).status).not.toBe(200);
  }
  const reserve=()=>pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_machine_read_reserved'",[id]);
  for(const [event,key] of [['managed_pr_review_consumed','permit_id'],['managed_pr_merge_reserved','intent_sha256'],['managed_delivery_recovery_attempt','retry']]){
   const {rows:[row]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type=$2 AND payload->>'run_id'=$3 LIMIT 1",[id,event,run]);
   await pool.query("UPDATE task_events SET payload=payload-($2::text) WHERE id=$1",[row.id,key]);
   expect((await post(body)).status).not.toBe(200);
   await pool.query("UPDATE task_events SET payload=$2 WHERE id=$1",[row.id,row.payload]);
  }
  await pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[r.authority_id]);
  expect((await post(body)).status).not.toBe(200);
  await pool.query("UPDATE tasks SET status='in_progress' WHERE id=$1",[r.authority_id]);
  expect((await reserve()).rowCount).toBe(0);
  const {rows:[outcome]}=await pool.query("SELECT id,payload,created_at::text FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_deferred' AND payload->>'attempt_id'=$2",[id,review.attempt_id]);
  await pool.query("UPDATE task_events SET payload=$2 WHERE id=$1",[outcome.id,{...outcome.payload,code:'VERIFIED_MERGE_GITHUB_PENDING'}]);
  expect((await post(body)).status).toBe(409);
  await pool.query("UPDATE task_events SET payload=$2,created_at=clock_timestamp() WHERE id=$1",[outcome.id,outcome.payload]);
  expect((await post(body)).body.code).toBe('VERIFIED_MERGE_MANAGED_RETRY_PENDING');
  await pool.query('UPDATE task_events SET created_at=$2 WHERE id=$1',[outcome.id,outcome.created_at]);
  expect((await reserve()).rowCount).toBe(0);
  // 分别验证非机读结果、审批撤销两种终止分支，每次还原隔离库场景。
  for(const revoke of [false,true]) {
   const write=process.env.DIRECTOR_INTAKE_WRITE;
   reader.readMachineResult.mockImplementationOnce(async()=>{
    if(revoke)process.env.DIRECTOR_INTAKE_WRITE='0';
    return {mode:'authorized_automation',user_read:true};
   });
   let failed;
   try {failed=await post(body);}finally{process.env.DIRECTOR_INTAKE_WRITE=write;}
   expect(failed.body.code).toBe(revoke?'DIRECTOR_MACHINE_REVOKED':'VERIFIED_MERGE_MACHINE_REVIEW_UNCONFIRMED');
   expect((await reserve()).rowCount).toBe(1);
   expect((await post(body)).status).toBe(409);
   const history=await pool.query("SELECT event_type FROM task_events WHERE task_id=$1 AND event_type IN ('director_machine_consumed','managed_machine_read_failed','verified_merge_reconciled')",[id]);
   expect(history.rows).toEqual([{event_type:'managed_machine_read_failed'}]);
   await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type IN ('managed_machine_read_failed','managed_machine_read_reserved')",[id]);
  }
  const pair=await Promise.all([post(body),post(body)]);
  const success=pair.find(x=>x.status===200);
  expect(success?.body,JSON.stringify(pair.map(x=>x.body.code))).toMatchObject({status:'completed',merge_sha:verified.merge_sha,replay:false});
  expect((await reserve()).rowCount).toBe(1);
  expect((await post(body)).body).toMatchObject({status:'completed',replay:true});
  expect((await post({...plain,machine_read_review:{...review,blocking_pid:103}})).status).not.toBe(200);
  const {rows:[event]}=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='director_machine_consumed'",[id]);
  await pool.query("UPDATE task_events SET payload=payload-'consumer_sha256' WHERE id=$1",[event.id]);
  expect((await post(body)).status).toBe(409);
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[event.id,event.payload]);
  expect(event.payload).toMatchObject({mode:'machine_consumer',user_read:false});
  expect(event.payload.receipt_id).not.toBe(ordinary.receipt_id);
  expect(await checkOrdinary()).toMatchObject({director_delivery:{receipt_id:ordinary.receipt_id}});
  return success.body;
 } finally {
  if(prior===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=prior;
 }
}
