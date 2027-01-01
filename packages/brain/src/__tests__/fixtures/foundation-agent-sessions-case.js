import {it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {foundationHttpFixture} from './workflow-foundation-http.js';
import {preparedFoundationRun} from '../../workflow-foundation/contracts.js';
import {reconcileFoundationTask} from '../../workflow-foundation/reconcile.js';
import {digest} from '../../orchestrator/commander-decision.js';
import {activityProgressOf} from '../../lib/notion-activity-progress.js';

it.each(['completed','blocked','failed','goal_unmet','unresolved'])('发布的纯 Skill 按通用回执结单，且真实数据库保留本次运行的交件及主子会话 (%s)',async scenario=>{
 const status=['goal_unmet','unresolved'].includes(scenario)?'completed':scenario;
 const fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false,
  nativeActivityKeys:['digest','review']});
 try {
  const {registration,release}=await fixture.publish();
  const submitted=await fixture.request('/workflow-foundation/tasks',{
   workflow_id:registration.workflow_id,release_id:release.id,input:{challenge:'回执验收'},idempotency_key:randomUUID(),
  });
  expect(submitted.status).toBe(201);
  const taskId=submitted.body.task.id,machine_id='fixture-host';
  const claim=await fixture.request('/workflow-foundation/claim',{machine_id,task_id:taskId});
  expect(claim.status).toBe(200);
  const {job}=claim.body,profile=JSON.parse(fixture.profileDocument),runtime_revision='f'.repeat(64);
  const run=preparedFoundationRun(job,profile.contract,runtime_revision);
  const ready=await fixture.request(`/workflow-foundation/tasks/${taskId}/ready`,{
   machine_id,run_id:job.run_id,profile_document:fixture.profileDocument,runtime_revision,
   definition_sha256:run.definition_sha256,
  });
  expect(ready).toMatchObject({status:200,body:{run}});
  const original=(await fixture.pool.query('SELECT result FROM tasks WHERE id=$1',[taskId])).rows[0];
  expect(original.result.foundation_runner).toMatchObject({completion_mode:'skill-deliveries-v1'});
  expect(original.result.foundation_runner).not.toHaveProperty('result_verifier_sha256');
  const workflow_result={task_id:taskId,run_id:job.run_id,status:'completed',summary:'按 Activity 读回摘要',
   evidence:[{ref:'fixture:challenge-digest'}],
   deliveries:run.contract.activities.map(({key})=>({activity_key:key,outputs:{ref:'fixture:challenge-digest'}}))};
  if(status==='blocked'){
   workflow_result.status='needs_review';
   workflow_result.deliveries.pop();
   for(const [id,action] of [['digest','start'],['digest','delivered'],['review','start'],['review','fail']]){
    const progress=await fixture.request(`/workflow-foundation/tasks/${taskId}/activity-progress`,{machine_id,run_id:job.run_id,id,action});
    expect(progress.status).toBe(200);
   }
  }
  if(status==='failed')Object.assign(workflow_result,{status:'failed',deliveries:[]});
  const run_review={task_id:taskId,run_id:job.run_id,goal_met:scenario!=='goal_unmet',
    issues:scenario==='unresolved'?[{activity_id:'digest',category:'skill',recovered:false,lesson:'内部教训'}]:[],
    suggestion:'内部建议'};
  const main={thread_id:randomUUID(),activity_id:null,status:'aborted',model:'fixture-main',
   started_at:'2026-12-14T08:00:00.000Z',ended_at:'2026-12-14T08:00:31.123Z',tokens_in:100,tokens_out:10,cached_tokens:80};
  const child={thread_id:randomUUID(),activity_id:'digest',model:'fixture-child',status:'completed',
   started_at:'2026-12-14T08:00:01.000Z',ended_at:'2026-12-14T08:00:02.456Z',tokens_in:30,tokens_out:0,cached_tokens:20};
  const retry={...child,thread_id:randomUUID(),started_at:'2026-12-14T08:00:03.000Z',ended_at:'2026-12-14T08:00:04.456Z'};
  const review={thread_id:randomUUID(),activity_id:'review',tokens_in:-1,model:'bad model',started_at:'bad'};
  const agent_sessions=[{...main,prompt:'private'},retry,child,child,null,{...child,thread_id:randomUUID(),activity_id:'foreign'},review];
  const readWorkflow=async()=>({workflowID:`commander-foundation:${job.run_id}`,applicationVersion:run.runtime_revision,
   status:'SUCCESS',input:[run,'native-parent'],output:{task_id:taskId,run_id:job.run_id,status:'agent_exited',
    agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl',agent_sessions,...(status==='completed'?{run_review}:{})},workflow_result}});
  const reconcile=()=>reconcileFoundationTask(fixture.pool,taskId,{machine_id,run_id:job.run_id},{readWorkflow});
  expect((await reconcile()).status).toBe(status);
  expect((await reconcile()).status).toBe(status);
  const {rows:[saved]}=await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId]);
  expect(saved).toMatchObject({status,result:{
   foundation_reconciliation:{status,dbos_status:'SUCCESS',result_sha256:digest(saved.result.foundation_result)},foundation_result:{workflow_result},
  }});
  const steps=saved.result.handoff.next_steps;
  if(scenario==='completed')expect(steps).toEqual([]);
  else {
   expect(steps).toHaveLength(1);
   expect(steps[0]).toMatchObject({kind:'note',title:expect.stringContaining('原主')});
   expect(steps[0].title).toContain('不重放');
   expect(steps[0].detail).toContain(status==='completed'?'完成疑点':status==='blocked'?'非收尾':'无交件');
   expect(steps[0].detail).toContain(status==='completed'?(scenario==='unresolved'?'活动序号 1':'目标未达'):'缺复盘');
   expect(JSON.stringify(steps)).not.toMatch(/内部|fixture|digest|native/);
  }
  expect(saved.result.foundation_result).not.toHaveProperty('workflow_verification');
  if(status==='completed')expect(activityProgressOf({...saved,id:taskId,
   workflow_activities:run.contract.activities.map(({key})=>({id:key,label:key})),
  })).toBe('██████████ 100% · 2/2 已完成');
  const {rows}=await fixture.pool.query('SELECT status,result FROM task_runs WHERE task_id=$1',[taskId]);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe(status==='completed'?'success':'failed');
  expect(rows[0].result.agent_sessions).toEqual([
   {...main,attempt:1,duration_ms:31123,outcome:status},
   {...child,attempt:1,duration_ms:1456,outcome:'unknown'},
   {...retry,attempt:2,duration_ms:1456,outcome:status==='failed'?'unknown':'delivered'},
   {thread_id:review.thread_id,activity_id:'review',attempt:1,duration_ms:null,outcome:status==='completed'?'delivered':status==='failed'?'unknown':'fail',
    status:'unknown',model:null,started_at:null,ended_at:null,tokens_in:null,tokens_out:null,cached_tokens:null},
  ]);
  for(const result of [saved.result,rows[0].result])expect(result.foundation_result.agent_process).not.toHaveProperty('agent_sessions');
 }finally{await fixture.close();}
},30000);

it('缺起点时按同一活动的线程绑定顺序归属重试，早期中止不领后续交付',async()=>{
 const {agentRunMetrics}=await import('../../workflow-foundation/agent-sessions.js');
 const first={thread_id:randomUUID(),activity_id:'audit',status:'aborted'};
 const next={thread_id:randomUUID(),activity_id:'audit',started_at:'2026-12-14T10:00:01.000Z',status:'completed'};
 const proof={sessions:[first,next],result:{workflow_result:{deliveries:[{activity_key:'audit'}]}}};
 const result=agentRunMetrics(proof,{activities:[{key:'audit'}]},[]);
 expect(result.agent_sessions).toMatchObject([
  {...first,attempt:1,outcome:'unknown'}, {...next,attempt:2,outcome:'delivered'},
 ]);
});
