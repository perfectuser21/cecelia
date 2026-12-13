import * as escalation from '../../alertness/escalation.js';
import {it,expect,vi} from 'vitest';
import {foundationHttpFixture} from './workflow-foundation-http.js';

it('操作员只能定向恢复同一暂停事件的未领取冻结单，重放、人工暂停和其他任务不受影响',async()=>{
 const fixture=await foundationHttpFixture();
 const level=vi.spyOn(escalation,'getCurrentResponseLevel').mockReturnValue('emergency_brake');
 try{
  const {registration,release}=await fixture.publish();
  const submit=async key=>(await fixture.request('/workflow-foundation/tasks',{
   workflow_id:registration.workflow_id,release_id:release.id,input:{label:key},idempotency_key:key
  })).body.task.id;
  const id=await submit('original'),other=await submit('other'),manual=await submit('manual');
  const previous=await submit('prior-run'),claimed=await submit('claimed'),drift=await submit('drift');
  const read=async id=>(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  await fixture.pool.query(escalation.buildCancelPendingQuery(false),[[],['api'],'escalation_emergency_brake']);
  await fixture.pool.query("UPDATE tasks SET status_history=jsonb_set(status_history,'{-1,source}',to_jsonb('operator'::text)) WHERE id=$1",[manual]);
  await fixture.pool.query("INSERT INTO task_runs(task_id,run_id) VALUES($1,'prior-run')",[previous]);
  await fixture.pool.query("UPDATE tasks SET claimed_at=NOW() WHERE id=$1",[claimed]);
  await fixture.pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{workflow_definition,snapshot_sha256}',to_jsonb('drift'::text)) WHERE id=$1",[drift]);
  const original=await read(id),sibling=await read(other),human=await read(manual);
  const body={machine_id:'fixture-host',paused_at:original.status_history.at(-1).changed_at};
  const resume=(target=id,changes={},options)=>fixture.request('/workflow-foundation/tasks/'+target+'/resume-preclaim',{...body,...changes},options);
  expect((await resume(id,{},{auth:false})).status).toBe(401);
  expect((await resume()).body.error).toBe('foundation_recovery_not_ready');
  level.mockReturnValue('auto_recovery');
  expect((await resume(id,{machine_id:'other-host'})).status).toBe(409);
  expect((await resume(id,{paused_at:'2026-01-01T00:00:00+00:00'})).status).toBe(409);
  expect((await resume(manual)).status).toBe(409);
  expect((await resume(previous)).body.error).toBe('foundation_task_already_run');
  expect((await resume(claimed)).body.error).toBe('foundation_pause_conflict');
  expect((await resume(drift)).body.error).toBe('foundation_definition_changed');
  expect((await resume(id,{workflow_input:{label:'changed'}})).status).toBe(400);
  expect(await read(id)).toEqual(original);
  const replies=await Promise.all([resume(),resume()]);
  expect(replies.map(r=>r.status).sort()).toEqual([200,409]);
  const row=await read(id);
  expect(row.payload).toEqual(original.payload);
  expect(row).toMatchObject({status:'queued',error_message:null});
  expect(row.status_history.at(-1)).toMatchObject({from:'paused',to:'queued',source:'foundation_operator_preclaim_recovery'});
  expect(await read(other)).toEqual(sibling);
  expect(await read(manual)).toEqual(human);
  const claim=await fixture.request('/workflow-foundation/claim',{task_id:id,machine_id:body.machine_id});
  expect(claim.body.job.definition.release_id).toBe(release.id);
 }finally{level.mockRestore();await fixture.close();}
},30000);
