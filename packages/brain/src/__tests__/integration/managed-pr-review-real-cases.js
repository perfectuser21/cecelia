import express from 'express';
import request from 'supertest';
import {randomUUID} from 'node:crypto';
import {expect} from 'vitest';

export async function attachReviewedCandidate({pool,f,run,remote,candidate,criteria,githubOptions,networkState,singleRecording=false}) {
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const app=express();app.use(express.json());registerTaskStatusRoutes(app);
 const reader=express.Router();registerTaskReadRoutes(reader,pool,{managedPrReviewOptions:{reservationOptions:{githubOptions}}});app.use('/read',reader);
 const api=createCodingMergeGateRouter({pool,managedPrReviewOptions:{githubOptions}});app.use('/internal',api);
 const priorToken=process.env.CECELIA_INTERNAL_TOKEN;process.env.CECELIA_INTERNAL_TOKEN='isolated-test-internal-token';
 try {
  const patch=value=>request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:value}});
  const saved=await patch(candidate);expect(saved.status,JSON.stringify(saved.body)).toBe(200);
  const {readManagedPrCandidateCapability}=await import('../../lib/managed-pr-candidate-write.js');
  const before=await readManagedPrCandidateCapability(pool,f.input.task_id,run,{githubOptions});
  const permit=()=>request(app).get(`/read/${f.input.task_id}/managed-pr-review-permit`).query({run_id:run});
  expect((await permit()).status).toBe(204);
  const completion=()=>request(app).get(`/read/${f.input.task_id}/managed-pr-review-completion`).query({run_id:run});
  expect((await completion()).status).toBe(204);
  const review={task_id:f.input.task_id,run_id:run,repo:remote.repo,pr_number:remote.number,head_sha:remote.head,base_sha:remote.main,
   thread_id:randomUUID(),parent_thread_id:randomUUID(),depth:1,agent_path:'/root/independent_verification',model:'gpt-6.3-astra',effort:'high',service_tier:'fast',thread_settings_sha256:'9'.repeat(64),
   turn_context_sha256:'7'.repeat(64),report_sha256:'8'.repeat(64),verifier:'independent-qa',verdict:'PASS',cwd_verified:true,operator_verified:true};
  const report={schema_version:'managed-pr-review-approval/v1',approval_id:randomUUID(),verdict:'APPROVED',approved_by:f.input.authority_claimer,
   old_candidate_sha256:before.candidate.candidate_sha256,independent_review:review,criteria};
  const input={...f.input,run_id:run,report:JSON.stringify(report)};
  const item={path:`/fixture/.managed-pr-review-${review.report_sha256}.txt`,sha256:review.report_sha256,command:'native subagent review',result:'PASS',
   verifier:review.verifier,head_sha:remote.head,base_sha:remote.main};
  const next={...candidate,recorded_at:new Date().toISOString(),facts:[...candidate.facts,'native subagent review'],evidence:[...candidate.evidence,item],
   dod_evidence:Object.fromEntries(criteria.map(key=>[key,review.report_sha256]))};
  expect((await patch(next)).status).toBe(409);
  expect((await request(app).post('/internal/managed-pr-review').send(input)).status).toBe(401);
  const authorize=()=>request(app).post('/internal/managed-pr-review').set('Authorization','Bearer isolated-test-internal-token').send(input);
  for(const mismatch of [{service_tier:'priority'},{service_tier:undefined,thread_settings_sha256:undefined},{thread_settings_sha256:undefined},{effort:'medium'},{model:'gpt-6.1-terra'},{model:'gpt-6.1-sol'},{model:'gpt-6-astra'},{model:'unapproved'}]) {
   const wrong={...input,report:JSON.stringify({...report,independent_review:{...review,...mismatch}})};
   const denied=await request(app).post('/internal/managed-pr-review').set('Authorization','Bearer isolated-test-internal-token').send(wrong);
   expect(denied.status,JSON.stringify(mismatch)).toBe(409);
  }
  const route=(await pool.query('SELECT id,evidence FROM work_routing_receipts WHERE task_id=$1',[f.input.task_id])).rows[0];
  const changeType=async type=>{
   await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{coding_task_type}',to_jsonb($2::text)) WHERE id=$1",[f.input.task_id,type]);
   await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_model_selection,coding_task_type}',to_jsonb($2::text)) WHERE id=$1",[route.id,type]);
  };
  await pool.query("UPDATE work_routing_receipts SET evidence=evidence-'director_model_selection' WHERE id=$1",[route.id]);
  expect((await authorize()).status).toBe(409);
  await pool.query('UPDATE work_routing_receipts SET evidence=$2 WHERE id=$1',[route.id,route.evidence]);
  const attempts=await Promise.all([authorize(),authorize()]);expect(attempts.some(x=>x.status===200),JSON.stringify(attempts.map(x=>x.body))).toBe(true);
  const events=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_authorized' AND payload->>'run_id'=$2",[f.input.task_id,run]);expect(events.rowCount).toBe(1);
  expect((await permit()).body).toMatchObject({schema_version:'managed-pr-review-permit/v1',service_tier:'fast',thread_settings_sha256:review.thread_settings_sha256,run_id:run,report_sha256:review.report_sha256,verdict:'PASS',criteria});
  await changeType('test');
  expect((await permit()).status).toBe(409);expect((await patch(next)).status).toBe(409);
  await changeType('general');
  const {recordProjectionCommand}=await import('../../projection/commands.js');
  await recordProjectionCommand(pool,{target:'notion',externalId:`review-stop-${run}`,entityId:f.input.authority_id,commandType:'cancel_requested'});
  expect((await permit()).status).toBe(409);expect((await patch(next)).status).toBe(409);
  await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[f.input.authority_id]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{report_sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[events.rows[0].id]);
  expect((await permit()).status).toBe(409);await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[events.rows[0].id,events.rows[0].payload]);
  const expired={...events.rows[0].payload,issued_at:'2000-01-01T00:00:00.000Z',expires_at:'2000-01-01T00:10:00.000Z'};
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[events.rows[0].id,expired]);
  expect((await permit()).status).toBe(204);expect((await patch(next)).status).toBe(409);
  expect((await authorize()).body).toMatchObject({status:'expired',permit_id:expired.permit_id});
  const renewedInput={...input,report:JSON.stringify({...report,approval_id:randomUUID()})};
  const renew=()=>request(app).post('/internal/managed-pr-review').set('Authorization','Bearer isolated-test-internal-token').send(renewedInput);
  const renewals=await Promise.all([renew(),renew()]);expect(renewals.some(x=>x.status===200),JSON.stringify(renewals.map(x=>x.body))).toBe(true);
  const renewed=(await permit()).body;expect(renewed.permit_id).not.toBe(expired.permit_id);
  expect((await patch({...next,evidence:[...candidate.evidence,{...item,verifier:'wrong-reviewer'}]})).status).toBe(409);
  const accepted=await Promise.all(singleRecording?[patch(next)]:[patch(next),patch(next)]);expect(accepted.every(x=>x.status===200),JSON.stringify(accepted.map(x=>x.body))).toBe(true);
  expect((await pool.query("SELECT 1 FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[f.input.task_id,run])).rowCount).toBe(1);
  expect((await pool.query("SELECT payload->>'permit_id' AS id FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[f.input.task_id,run])).rows[0].id).toBe(renewed.permit_id);
  expect((await permit()).status).toBe(204);
  await changeType('test');expect((await completion()).status).toBe(409);await changeType('general');
  const completed=await completion();
  expect(completed.status,JSON.stringify(completed.body)).toBe(200);
  expect(completed.body).toMatchObject({schema_version:'managed-pr-review-completed/v1',task_id:f.input.task_id,run_id:run,permit_id:renewed.permit_id,report_sha256:review.report_sha256,head_sha:remote.head,main_sha:remote.main});
  const consumed=await pool.query("SELECT id,payload FROM task_events WHERE task_id=$1 AND event_type='managed_pr_review_consumed' AND payload->>'run_id'=$2",[f.input.task_id,run]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{new_candidate_sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[consumed.rows[0].id]);
  expect((await completion()).status).toBe(409);
  await pool.query('UPDATE task_events SET payload=$2 WHERE id=$1',[consumed.rows[0].id,consumed.rows[0].payload]);
  await recordProjectionCommand(pool,{target:'notion',externalId:`review-completion-stop-${run}`,entityId:f.input.authority_id,commandType:'cancel_requested'});
  expect((await completion()).status).toBe(409);
  await pool.query("DELETE FROM projection_commands WHERE entity_id=$1 AND command_type='cancel_requested'",[f.input.authority_id]);
  expect((await request(app).get(`/read/${f.input.task_id}/managed-pr-review-completion`).query({run_id:randomUUID()})).status).toBe(409);
  await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",[f.input.task_id]);
  expect((await completion()).status).toBe(409);
  await pool.query("UPDATE tasks SET claimed_at=claimed_at-interval '1 microsecond' WHERE id=$1",[f.input.task_id]);
  if(networkState){const original=networkState.main;networkState.main='c'.repeat(40);expect((await completion()).status).toBe(409);networkState.main=original;}
  const simultaneous=await Promise.all([completion(),completion()]);expect(simultaneous.some(r=>r.status===200)).toBe(true);expect(simultaneous.every(r=>[200,409].includes(r.status))).toBe(true);
  expect((await patch({...next,evidence:[...next.evidence,{...item,sha256:'a'.repeat(64)}]})).status).not.toBe(200);
  return {candidate:next,review};
 } finally {if(priorToken===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=priorToken;}
}
