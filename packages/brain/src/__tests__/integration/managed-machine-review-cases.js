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
  const pair=await Promise.all([post(body),post(body)]);
  const success=pair.find(x=>x.status===200);
  expect(success?.body,JSON.stringify(pair.map(x=>x.body.code))).toMatchObject({status:'completed',merge_sha:verified.merge_sha,replay:false});
  expect((await reserve()).rowCount).toBe(1);
  expect((await post(body)).body).toMatchObject({status:'completed',replay:true});
  expect((await post({...plain,machine_read_review:{...review,blocking_pid:103}})).status).not.toBe(200);
  return success.body;
 } finally {
  if(prior===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=prior;
 }
}
