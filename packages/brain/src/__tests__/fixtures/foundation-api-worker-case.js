import {afterEach,it,expect} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {foundationHttpFixture,until} from './workflow-foundation-http.js';
import {ingestApiWorkflow} from './foundation-notion-inlet.js';
import {verifyRunProjection} from './foundation-run-projection.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';
import {buildTaskRunNotionBodyBlock,foundationTaskRunPageId} from '../../notion-push-sync.js';

let fixture;
afterEach(async()=>{await fixture?.close();fixture=null;});

async function runOnce(taskId) {
 const result=await fixture.worker(taskId).done;
 expect(result.code,JSON.stringify(result)).toBe(0);
 const receipt=JSON.parse(result.stdout.trim().split('\n').at(-1));
 expect(receipt.task_id).toBe(taskId);
 if(receipt.status!=='in_progress')return;
 // Worker 先退出时，只向原运行查询 DBOS 收账，不重新发起模型调用。
 await until(async()=>{
  await new Promise(resolve=>setTimeout(resolve,500));
  const response=await fixture.request('/workflow-foundation/tasks/'+taskId+'/reconcile',{
   machine_id:'fixture-host',run_id:receipt.run_id,
  });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({task_id:taskId,run_id:receipt.run_id});
  return response.body.status;
 },status=>['completed','failed','blocked'].includes(status),15000);
}

it('Notion 入口经真实底座 Worker 调用 API 并在运行账本和投影保留交件',async()=>{
 const real=process.env.FOUNDATION_REAL_API_VERIFY==='1';
 const skill='---\nname: fixture-workflow\nversion: 1.0.0\ndescription: 计算摘要并交件\n---\n读取任务输入 challenge，用代码计算其 UTF-8 SHA-256。交件 digest 的 outputs.sha256 写入完整十六进制摘要，evidence 引用 inline:sha256:摘要。计算成功后状态 completed，按外层格式返回。';
 fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false,nativeProvider:'openai_agents',
  ...(real?{nativeModel:'gpt-6-astra',nativeWorkflowText:skill,nativeTimeoutMs:180000}:{})});
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID(),tenantId=randomUUID(),challenge=randomUUID();
 const bindingJson=JSON.stringify({[fixture.key]:{workflow_id:registration.workflow_id,release_id:release.id,source_tenant_id:'fixture',tenant_id:tenantId}});
 const {taskId}=await ingestApiWorkflow(fixture,pageId,bindingJson,{challenge});
 fixture.env.OPENAI_AGENTS_API_KEY=real?process.env.FOUNDATION_REAL_API_KEY:'fixture-only';
 delete fixture.env.FOUNDATION_REAL_API_KEY;
 if(real&&!fixture.env.OPENAI_AGENTS_API_KEY)throw Error('fixture_real_api_key_missing');
 if(!real)fixture.env.NODE_OPTIONS='--import='+pathToFileURL(path.join(fixture.brain,'src/__tests__/fixtures/foundation-fake-agents-preload.mjs')).href;
 await runOnce(taskId);
 const task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const run=(await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows[0];
 expect(task.status).toBe('completed');expect(run.status).toBe('success');
 expect(run.result.run_report).toMatchObject({status:'completed',delivered_keys:['digest']});
 expect(run.result.agent_sessions).toHaveLength(1);
 expect(run.result.agent_sessions[0]).toMatchObject({status:'completed',activity_id:null,tokens_in:null,tokens_out:null});
 expect(run.result.agent_sessions[0].thread_id).toMatch(/^api:[0-9a-f]{64}$/);
 if(!real)expect(run.result.run_report.review?.goal_met).toBe(true);
 const delivery=run.result.foundation_result.workflow_result;
 const expected=createHash('sha256').update(challenge).digest('hex');
 expect(delivery).toMatchObject({task_id:taskId,run_id:run.run_id,deliveries:[{activity_key:'digest',outputs:{sha256:expected}}]});
 expect(run.context.foundation_notion).toEqual({task_id:taskId,tenant_id:tenantId,notion_page_id:pageId});
 const projection={...run,task_payload:task.payload,task_tenant_id:task.tenant_id,task_page_id:null};
 expect(foundationTaskRunPageId(projection,ENGLISH_TASKS_DB)).toBe(pageId);
 expect(JSON.stringify(buildTaskRunNotionBodyBlock(projection))).toContain(expected);
},240000);

it.each([['通过',false],['拒绝',true]])('Notion 入口经 API Activity、独立检查和运行记录投影：%s',async(_label,apiReject)=>{
 const real=process.env.FOUNDATION_REAL_NOTION_API==='1',realKey=process.env.FOUNDATION_REAL_NOTION_KEY;
 if(real&&!realKey)throw Error('fixture_real_api_key_missing');
 if(real)delete process.env.FOUNDATION_REAL_NOTION_KEY;
 try{
 fixture=await foundationHttpFixture({apiActivity:true,apiReject,nativeTimeoutMs:real?180000:60000,nativeModel:real?'gpt-6-astra':'fixture-model'});
 const {registration,release}=await fixture.publish({environment:'production'});
 const pageId=randomUUID(),tenantId=randomUUID();
 const bindingJson=JSON.stringify({[fixture.key]:{workflow_id:registration.workflow_id,release_id:release.id,source_tenant_id:'fixture',tenant_id:tenantId}});
 const {taskId}=await ingestApiWorkflow(fixture,pageId,bindingJson,{label:'隔离测试'},randomUUID());
 fixture.env.OPENAI_AGENTS_API_KEY=real?realKey:'fixture-only';
 if(!real)fixture.env.NODE_OPTIONS='--import='+pathToFileURL(path.join(fixture.brain,'src/__tests__/fixtures/foundation-fake-api-activity-preload.mjs')).href;
 await runOnce(taskId);
 const task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const run=(await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows[0];
 const outcome=task.result?.foundation_reconciliation;
 const diagnostic={dbos:outcome?.dbos_status,status:run.status,reason:outcome?.reason_code??task.blocked_detail?.reason?.match?.(/^[a-z_]{1,80}$/)?.[0]};
 expect(task.status,JSON.stringify(diagnostic)).toBe(apiReject?'blocked':'completed');expect(run.status).toBe(apiReject?'failed':'success');
 expect(run.context.foundation_notion).toEqual({task_id:taskId,tenant_id:tenantId,notion_page_id:pageId});
 const projection={...run,task_payload:task.payload,task_tenant_id:task.tenant_id,task_page_id:null};
 expect(foundationTaskRunPageId(projection,ENGLISH_TASKS_DB)).toBe(pageId);
 const body=JSON.stringify(buildTaskRunNotionBodyBlock(projection));
 expect(body).toContain('运行报告');
 expect(body).toContain('Agent 执行明细');
 const sessions=run.result.agent_sessions;
 expect(sessions.some(s=>s.activity_id===null && s.status==='completed')).toBe(true);
 expect(sessions.some(s=>s.activity_id==='digest' && s.status==='completed')).toBe(true);
 expect(sessions.every(s=>Number.isFinite(s.duration_ms) && s.tokens_in===null)).toBe(true);
 if(!apiReject) {
  expect(run.result.run_report.delivered_keys).toEqual(run.result.run_report.activity_keys);
  expect(body).toContain('Activity 交件 1/1');
  expect(sessions.some(s=>s.activity_id==='digest' && s.outcome==='delivered')).toBe(true);
 }else expect(run.result.run_report.delivered_keys??[]).toEqual([]);
 expect(body).toContain(apiReject?'needs_review':'verified');
 expect(body).not.toContain('fixture-only');
 await verifyRunProjection(fixture.pool,run,pageId,apiReject?'needs_review':'verified');
 }finally{if(real)process.env.FOUNDATION_REAL_NOTION_KEY=realKey;}
},240000);
