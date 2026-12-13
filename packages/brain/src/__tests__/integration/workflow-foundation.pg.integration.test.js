import '../fixtures/foundation-api-skill-identity-case.js';
import {verifyRunProjection} from '../fixtures/foundation-run-projection.js';
import '../fixtures/foundation-preclaim-recovery-case.js';
import '../fixtures/foundation-device-diagnostic-case.js';
import '../fixtures/notion-registered-dispatch-case.js';
import {afterAll,afterEach,it,expect,vi} from 'vitest';

// 深度回归有两座隔离库。API 的私有 schema 与 DBOS 宿主必须使用同一座 scratch。
vi.hoisted(() => {
 if (process.env.CI !== 'true' || !process.env.TEST_DB_URL) return;
 const target = new URL(process.env.TEST_DB_URL);
 if (!['postgres:', 'postgresql:'].includes(target.protocol) ||
     !['localhost', '127.0.0.1'].includes(target.hostname) ||
     target.pathname !== '/cecelia_scratch' || target.search || target.hash) {
   throw Error('foundation_fixture_requires_local_scratch');
 }
 vi.stubEnv('DB_NAME', 'cecelia_scratch');
 vi.stubEnv('DB_HOST', target.hostname);
 vi.stubEnv('DB_PORT', target.port || '5432');
 vi.stubEnv('DB_USER', decodeURIComponent(target.username));
 vi.stubEnv('DB_PASSWORD', decodeURIComponent(target.password));
});
afterAll(() => vi.unstubAllEnvs());
import {workflowFoundationDatabase} from '../fixtures/workflow-foundation-db.js';
import fs from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {runStandaloneWorkerOnce} from '../../../scripts/standalone-skill/worker.mjs';
import {digest} from '../../orchestrator/commander-decision.js';
import {reconcileSteps} from '../../lib/step-reconcile.js';
import {createFoundationTask} from '../../workflow-foundation/registry.js';
import {dispatchNotionLeadgen,ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';
import {dispatchNotionBilibili} from '../../notion-bilibili-dispatch.js';
import {ingestApiWorkflow} from '../fixtures/foundation-notion-inlet.js';
import {buildTaskRunNotionBodyBlock,foundationTaskRunPageId} from '../../notion-push-sync.js';
import {pushEnglishTask} from '../../lib/notion-english-task-sync.js';
import {PUSH_QIUMI_QUERY,pushQiumiStatus} from '../../notion-gtd-sync.js';
import {activityProgressOf} from '../../lib/notion-activity-progress.js';
import {buildTaskProgressBlock} from '../../projection/task-progress.js';
import path from 'node:path';
import {foundationHttpFixture,until} from '../fixtures/workflow-foundation-http.js';
import processState from '../../orchestrator/activity-supervisor-state.cjs';
import {unblockTask} from '../../task-updater.js';
import {claimFoundationTask,recoverPausedFoundationTasks} from '../../workflow-foundation/claim.js';
import {reconcileFoundationTask} from '../../workflow-foundation/reconcile.js';
import {preparedFoundationRun} from '../../workflow-foundation/contracts.js';
import {buildPauseLowPriorityQuery} from '../../alertness/escalation.js';
let fixture;
afterEach(async()=>{await fixture?.close();fixture=null;});

it('新底座Workflow使用既有冻结登记，重复登记复用同一身份和版本',async()=>{
 fixture=await workflowFoundationDatabase();
 const first=await fixture.register(),second=await fixture.register();
 expect(first.registration_protocol).toBe('definition-freeze-v1');
 expect(second.workflow_id).toBe(first.workflow_id);
 expect(second.current_definition_version_id).toBe(first.current_definition_version_id);
 expect(second.replayed).toBe(true);
 const count=await fixture.pool.query('SELECT count(*)::integer AS n FROM workflows WHERE key=$1',[fixture.key]);
 expect(count.rows[0].n).toBe(1);
 expect((await fixture.pool.query('SELECT * FROM task_runs')).rows).toHaveLength(0);
 await fixture.pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[fixture.task]);
 expect((await unblockTask(fixture.task,{db:fixture.pool})).success).toBe(true);
 expect((await fixture.pool.query('SELECT status FROM tasks WHERE id=$1',[fixture.task])).rows[0].status).toBe('queued');
},30000);

it('认证API登记→冻结Release→幂等Task→真实Worker/DBOS/产物→原Task及Run闭环',async()=>{
 fixture=await foundationHttpFixture();
 expect((await fixture.request('/workflow-foundation/catalog',undefined,{auth:false})).status).toBe(401);
 const {registration,release}=await fixture.publish();
 const input={workflow_id:registration.workflow_id,release_id:release.id,input:{label:'真实协议验收'},idempotency_key:'same-request'};
 const pair=await Promise.all([fixture.request('/workflow-foundation/tasks',input),fixture.request('/workflow-foundation/tasks',input)]);
 expect(pair.map(r=>r.status).sort()).toEqual([200,201]);
 const taskId=pair[0].body.task.id;expect(pair[1].body.task.id).toBe(taskId);
 expect((await fixture.request('/workflow-foundation/claim',{machine_id:'other-host',task_id:taskId})).body).toEqual({job:null});
 expect((await fixture.request('/workflow-foundation/tasks',{...input,input:{label:'冲突'}})).status).toBe(409);
 const execution=await fixture.worker(taskId).done;
 expect(execution,JSON.stringify(execution)).toMatchObject({code:0});
 const task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(task.status,JSON.stringify(task.result.foundation_reconciliation)).toBe('completed');
 const run=task.result.foundation_runner.run_id,workspace=path.join(fixture.stateRoot,run,'bundle');
 expect(JSON.parse(fs.readFileSync(path.join(workspace,'double.json'),'utf8')).result.outputs.answer).toBe(42);
 for(const name of ['prepare','double'])expect(fs.readFileSync(path.join(workspace,`${name}.effects`),'utf8')).toBe('x');
 const rows=(await fixture.pool.query('SELECT run_id,status,ended_at FROM task_runs WHERE task_id=$1',[taskId])).rows;
 expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({run_id:run,status:'success'});expect(rows[0].ended_at).toBeTruthy();
 expect((await fixture.pool.query(`SELECT status FROM ${fixture.dbosSchema}.workflow_status WHERE workflow_uuid=$1`,[`commander-foundation:${run}`])).rows[0].status).toBe('SUCCESS');
 expect((await fixture.request(`/workflow-foundation/tasks/${taskId}/reconcile`,{machine_id:'fixture-host',run_id:run})).body.status).toBe('completed');
 expect((await fixture.request(`/workflow-foundation/tasks/${taskId}/reconcile`,{machine_id:'fixture-host',run_id:run,status:'completed'})).status).toBe(400);
},90000);

it.each(['process','self_report','verified','wrong_verifier'])('无头 Codex 退出时按业务验收处理原单（%s）',async scenario=>{
 const hasResult=scenario!=='process',hasVerification=['verified','wrong_verifier'].includes(scenario);
 fixture=await foundationHttpFixture();
 const {registration,release}=await fixture.publish();
 const {task}=await createFoundationTask(fixture.pool,{
  workflow_id:registration.workflow_id,release_id:release.id,input:{label:'仅记录进程'},idempotency_key:'agent-exit-fixture',
 });
 const machine_id='fixture-host';
 const {job}=await claimFoundationTask(fixture.pool,{machine_id,task_id:task.id});
 const profile=JSON.parse(fixture.profileDocument);
 const run=preparedFoundationRun(job,profile.contract,'f'.repeat(64));
 const verifierDigest='c'.repeat(64);
 const prepared={...job,run,execution_mode:'native-parent',...(hasVerification?{result_verifier_sha256:verifierDigest}:{})};
 await fixture.pool.query("UPDATE tasks SET result=jsonb_build_object('foundation_runner',$2::jsonb) WHERE id=$1",[task.id,JSON.stringify(prepared)]);
 const agent_process={exit_code:0,transcript_path:'/fixture/native.jsonl'};
 const receipt={task_id:task.id,run_id:job.run_id,status:'agent_exited',agent_process};
 if(hasResult)receipt.workflow_result={task_id:task.id,run_id:job.run_id,status:'completed',
  summary:'活动已提交真实产物',evidence:[{ref:'record:42'}],
  deliveries:[{activity_key:run.contract.activities[0].key,outputs:{Report:[{id:'record:42'}]}}]};
 if(hasVerification)receipt.workflow_verification={verifier_sha256:scenario==='verified'?verifierDigest:'d'.repeat(64),
  definition_sha256:run.definition_sha256,result_sha256:digest(receipt.workflow_result),evidence:[{ref:'store:readback:42'}]};
 const readWorkflow=async()=>({workflowID:`commander-foundation:${job.run_id}`,applicationVersion:run.runtime_revision,
  status:'SUCCESS',input:[run,'native-parent'],output:receipt});
 const reconcile=()=>reconcileFoundationTask(fixture.pool,task.id,{machine_id,run_id:job.run_id},{readWorkflow});
 const expected=scenario==='verified'?'completed':hasResult?'blocked':'in_progress';
 expect((await reconcile()).status).toBe(expected);
 expect((await reconcile()).status).toBe(expected);
 expect(await claimFoundationTask(fixture.pool,{machine_id,task_id:task.id})).toEqual({job:null});
 const {rows:[saved]}=await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[task.id]);
 expect(saved.status).toBe(expected);
 if(scenario==='verified'){
  expect(saved.result).toMatchObject({summary:'活动已提交真实产物',
   foundation_reconciliation:{status:'completed',dbos_status:'SUCCESS'},foundation_result:{workflow_verification:receipt.workflow_verification}});
  expect(saved.result.evidence).toContainEqual({ref:'store:readback:42'});
  const {rows:runs}=await fixture.pool.query('SELECT status,ended_at FROM task_runs WHERE run_id=$1',[job.run_id]);
  expect(runs).toEqual([{status:'success',ended_at:expect.any(Date)}]);
 }else if(hasResult){
  expect(saved.result).toMatchObject({summary:'Workflow 已交件，待独立业务验收',
   foundation_reconciliation:{status:'blocked',dbos_status:'SUCCESS'},foundation_result:{workflow_result:receipt.workflow_result}});
  expect(saved.result.evidence).toContainEqual({ref:'record:42'});
  const {rows:runs}=await fixture.pool.query('SELECT status,ended_at FROM task_runs WHERE run_id=$1',[job.run_id]);
  expect(runs).toEqual([{status:'failed',ended_at:expect.any(Date)}]);
 }else{
  expect(saved.result.foundation_agent_process).toEqual({run_id:job.run_id,...agent_process});
  expect(saved.result.foundation_reconciliation).toBeUndefined();
 }
},30000);

it('发布的纯 Skill 按通用回执结单，且真实数据库保留本次运行的交件',async()=>{
 fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false,
  nativeActivityKeys:['digest','review']});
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
 const readWorkflow=async()=>({workflowID:`commander-foundation:${job.run_id}`,applicationVersion:run.runtime_revision,
  status:'SUCCESS',input:[run,'native-parent'],output:{task_id:taskId,run_id:job.run_id,status:'agent_exited',
   agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result}});
 const reconcile=()=>reconcileFoundationTask(fixture.pool,taskId,{machine_id,run_id:job.run_id},{readWorkflow});
 expect((await reconcile()).status).toBe('completed');
 expect((await reconcile()).status).toBe('completed');
 const {rows:[saved]}=await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId]);
 expect(saved).toMatchObject({status:'completed',result:{
  foundation_reconciliation:{status:'completed',dbos_status:'SUCCESS'},foundation_result:{workflow_result},
 }});
 expect(saved.result.foundation_result).not.toHaveProperty('workflow_verification');
 expect(activityProgressOf({...saved,id:taskId,
  workflow_activities:run.contract.activities.map(({key})=>({id:key,label:key})),
 })).toBe('██████████ 100% · 2/2 已完成');
 const {rows}=await fixture.pool.query('SELECT status FROM task_runs WHERE task_id=$1',[taskId]);
 expect(rows).toEqual([{status:'success'}]);
},30000);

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
 const execution=await fixture.worker(taskId).done;
 expect(execution,JSON.stringify(execution)).toMatchObject({code:0});
 const task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const run=(await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows[0];
 expect(task.status).toBe('completed');expect(run.status).toBe('success');
 const delivery=run.result.foundation_result.workflow_result;
 const expected=createHash('sha256').update(challenge).digest('hex');
 expect(delivery).toMatchObject({task_id:taskId,run_id:run.run_id,deliveries:[{activity_key:'digest',outputs:{sha256:expected}}]});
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
 const execution=await fixture.worker(taskId).done;
 expect(execution.code,JSON.stringify(execution)).toBe(0);
 const task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
 const run=(await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows[0];
 const outcome=task.result?.foundation_reconciliation;
 const diagnostic={dbos:outcome?.dbos_status,status:run.status,reason:outcome?.reason_code??task.blocked_detail?.reason?.match?.(/^[a-z_]{1,80}$/)?.[0]};
 expect(task.status,JSON.stringify(diagnostic)).toBe(apiReject?'blocked':'completed');expect(run.status).toBe(apiReject?'failed':'success');
 const projection={...run,task_payload:task.payload,task_tenant_id:task.tenant_id,task_page_id:null};
 expect(foundationTaskRunPageId(projection,ENGLISH_TASKS_DB)).toBe(pageId);
 const body=JSON.stringify(buildTaskRunNotionBodyBlock(projection));
 expect(body).toContain(apiReject?'needs_review':'verified');
 expect(body).not.toContain('fixture-only');
 await verifyRunProjection(fixture.pool,run,pageId,apiReject?'needs_review':'verified');
 }finally{if(real)process.env.FOUNDATION_REAL_NOTION_KEY=realKey;}
},240000);

it.each(['fixture_workflow_a','fixture_workflow_b'])('同一 Notion 通用入口按登记运行 %s 并保留回写目标',async workflowKey=>{
 fixture=await foundationHttpFixture({workflowKey});
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID(),tenantId=randomUUID();
 const request={workflow_id:registration.workflow_id,release_id:release.id,input:{label:'通用 Notion'},idempotency_key:pageId};
 const options={notionFoundation:{pageId,tenantId,workflowKey}};
 await expect(createFoundationTask(fixture.pool,request,{notionFoundation:{...options.notionFoundation,workflowKey:'wrong_workflow'}}))
  .rejects.toMatchObject({code:'foundation_notion_workflow_invalid'});
 const first=await createFoundationTask(fixture.pool,request,options);
 expect(first.task).toMatchObject({tenant_id:tenantId,payload:{source:'notion_foundation',notion_page_id:pageId,workflow_key:workflowKey}});
 expect((await createFoundationTask(fixture.pool,request,options)).task.id).toBe(first.task.id);
 expect((await fixture.worker(first.task.id).done).code).toBe(0);
 const rows=(await fixture.pool.query(PUSH_QIUMI_QUERY)).rows;
 const projected=rows.find(row=>row.id===first.task.id);
 expect(projected).toMatchObject({status:'completed',en_page_id:pageId});
 const patches=new Map();
 let block;
 const notion=async(_token,url,method,payload)=>{
  if(method==='PATCH')patches.set(url,payload);
  if(method==='GET'&&url===`/pages/${pageId}`)return {properties:{Status:{status:{name:'Delegated'}}}};
  if(method==='PATCH'&&url===`/blocks/${pageId}/children`)block={...payload.children[0],id:'progress-block'};
  if(method==='GET'&&url.startsWith(`/blocks/${pageId}/children?`))return {results:block?[block]:[],has_more:false};
  if(method==='GET'&&url.startsWith('/blocks/progress-block/children?'))return {results:block.toggle.children,has_more:false};
  return {};
 };
 expect(await pushEnglishTask('isolated-test',projected,notion)).toBe('pushed');
 expect(patches.get(`/pages/${pageId}`).properties.Status.status.name).toBe('Done');
 expect(JSON.stringify(block)).toContain('100%');
},90000);

it('旧版已投影的 Foundation 失败从同一运行补齐双语根因，下一轮去重', async () => {
 fixture=await workflowFoundationDatabase();
 const id=randomUUID(),runId=randomUUID(),zh=randomUUID(),en=randomUUID();
 const failure='依赖服务返回 HTTP 503';
 const final={task_id:id,run_id:runId,status:'failed',reason:failure};
 const result={foundation_runner:{task_id:id,run_id:runId},
  foundation_reconciliation:{run_id:runId,status:'failed',result_sha256:digest(final)},foundation_result:final,
  activity_events:[{id:'check',action:'fail',source:'native_agent'}]};
 const payload={source:'notion_foundation',notion_page_id:en,notion_zh_page_id:zh,
  workflow_activities:[{id:'check',label:'预检'}]};
 await fixture.pool.query(`INSERT INTO tasks(id,title,status,task_type,payload,result,notion_props)
  VALUES($1,'历史失败单','failed','workflow_dispatch',$2,$3,'{}')`,[id,payload,result]);
 // 保存发布前的真实旧版指纹，模拟两页已收到过终态。
 const stampOld=await fixture.pool.query(`UPDATE tasks SET notion_props=jsonb_build_object(
    'qiumi_pushed_receipt', md5(jsonb_build_array(status,error_message,blocked_reason,blocked_detail,result,
     payload->>'next_run_at',payload->'device_busy',notion_props->>'qiumi_control_feedback',
     payload->'workflow_activities')::text))
   WHERE id=$1 RETURNING notion_props->>'qiumi_pushed_receipt' AS fingerprint`,[id]);
 const title='历史失败单';
 const progress=activityProgressOf({status:'failed',result,workflow_activities:payload.workflow_activities});
 const oldBlock=(page,status,summary)=>({...buildTaskProgressBlock({title,status,result:{summary}}),id:`old-${page}`});
 const manual={id:'manual',type:'paragraph',paragraph:{rich_text:[]}};
 const blocks=new Map([
  [zh,[manual,oldBlock(zh,'执行失败',`${progress}\n${failure}`)]],
  [en,[oldBlock(en,'Failed',progress)]],
 ]);
 const notionReq=vi.fn(async(_token,url,method,body)=>{
  if(method==='GET'&&url===`/pages/${zh}`)return {properties:{状态:{status:{name:'执行失败'}}}};
  for(const [page,entries] of blocks){
   if(method==='PATCH'&&url===`/blocks/${page}/children`){entries.push({...body.children[0],id:`new-${page}`});return {};}
   if(method==='GET'&&url.startsWith(`/blocks/${page}/children?`))return {results:entries,has_more:false};
   for(const block of entries){
    if(method==='GET'&&url.startsWith(`/blocks/${block.id}/children?`))return {results:block.toggle.children,has_more:false};
    if(method==='DELETE'&&url===`/blocks/${block.id}`){blocks.set(page,entries.filter(entry=>entry!==block));return {};}
   }
  }
  return {};
 });
 const sync=()=>pushQiumiStatus(fixture.pool,'isolated-test',{notionReq});
 expect((await sync()).pushed).toBe(1);
 const first=notionReq.mock.calls.length;
 expect(blocks.get(zh)).toContainEqual(manual);
 for(const entries of blocks.values()){
  const managed=entries.filter(block=>block.type==='toggle');
  expect(managed).toHaveLength(1);
  expect(JSON.stringify(managed[0])).toContain(failure);
  expect(JSON.stringify(managed[0])).toContain('0%');
 }
 const read=async()=>(await fixture.pool.query(`SELECT result,notion_props->>'qiumi_pushed_receipt' AS fingerprint
   FROM tasks WHERE id=$1`,[id])).rows[0];
 const saved=await read();
 expect(saved.result).toEqual(result);
 expect(saved.fingerprint).not.toBe(stampOld.rows[0].fingerprint);
 expect((await sync()).pushed).toBe(0);
 expect(notionReq).toHaveBeenCalledTimes(first);
 expect(await read()).toEqual(saved);
});

it('通用任务尚未收尾时，用原运行的动作账显示最新 Activity，排除其他冻结版本', async () => {
 fixture=await foundationHttpFixture();
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID();
 const {task}=await createFoundationTask(fixture.pool,{
  workflow_id:registration.workflow_id,release_id:release.id,input:{label:'进度验收'},idempotency_key:pageId,
 },{notionFoundation:{pageId,tenantId:randomUUID(),workflowKey:fixture.key}});
 const runId=randomUUID();
 const definition='f'.repeat(64);
 await fixture.pool.query(`UPDATE tasks SET status='in_progress', result=$2 WHERE id=$1`,[
  task.id,{foundation_runner:{run_id:runId,run:{definition_sha256:definition}}},
 ]);
 const read=async ()=>(await fixture.pool.query(PUSH_QIUMI_QUERY)).rows.find(row=>row.id===task.id);
 const before=await read();
 expect(activityProgressOf(before)).toContain('第 1/2 项：prepare 待执行');
 const actionSchema='qa_actions_'+randomUUID().replaceAll('-','');
 await fixture.pool.query(`CREATE SCHEMA ${actionSchema}`);
 try {
  await fixture.pool.query(`CREATE TABLE ${actionSchema}.commander_activity_actions (LIKE commander_activity_actions INCLUDING ALL)`);
  const addAction=async (key,state,receipt,revision=definition,attempt=1)=>fixture.pool.query(
   `INSERT INTO ${actionSchema}.commander_activity_actions(action_id,run_id,activity_key,identity,state,result,deadline_ms,attempt)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
   [digest({runId,key,attempt}),runId,key,{task_id:task.id,run_id:runId,definition_sha256:revision,activity_key:key},state,receipt,Date.now()+60000,attempt],
  );
  await addAction('prepare','settled',{scope:'activity',activity_key:'prepare',status:'completed',activities:[
   {key:'prepare',validator_verdict:{verdict:'pass'},attempts:[{status:'completed'}]},
  ]});
  await addAction('double','settled',{scope:'activity',activity_key:'double',status:'completed',activities:[
   {key:'double',validator_verdict:{verdict:'pass'},attempts:[{status:'completed'}]},
  ]},'e'.repeat(64),2);
  await addAction('double','reserved',null);
  let during;
  const projectionReader={query:async text=>{
   const {rows}=await fixture.pool.query(text);
   during=rows.find(row=>row.id===task.id);
   return {rows:[]};
  }};
  await pushQiumiStatus(projectionReader,'isolated',{actionSchema});
  expect(during.receipt_fingerprint).not.toBe(before.receipt_fingerprint);
  expect(activityProgressOf(during)).toContain('50% · 第 2/2 项：double 执行中');
  expect(during.result.foundation_result).toBeUndefined();
 } finally { await fixture.pool.query(`DROP SCHEMA ${actionSchema} CASCADE`); }
},30000);

it('同一 Notion 页并发仅登记一个轻量任务并保留租户与原页，改输入须拒绝',async()=>{
 fixture=await foundationHttpFixture({workflowKey:'douyin_video_discovery',releaseTarget:'mmv'});
 const {registration,release}=await fixture.publish();
 const page=randomUUID();
 const input={workflow_id:registration.workflow_id,release_id:release.id,input:{binding_key:'test_phone',business:{keyword:'验收',max_candidates:1}},idempotency_key:'notion-101:'+page};
 const source={notionPageId:page,notionTenantId:'tenant-fixture'};
 const submit=(body=input,authority=source)=>createFoundationTask(fixture.pool,body,authority);
 const results=await Promise.all([submit(),submit()]);
 const taskId=results[0].task.id;
 expect(results.map(x=>x.created).sort()).toEqual([false,true]);
 expect(results[1].task.id).toBe(taskId);
 expect((await fixture.pool.query("SELECT id,tenant_id,payload FROM tasks WHERE payload->>'notion_page_id'=$1",[page])).rows).toEqual([
  expect.objectContaining({id:taskId,tenant_id:'tenant-fixture',payload:expect.objectContaining({source:'notion_leadgen_101',notion_page_id:page})})
 ]);
 await expect(submit({...input,input:{binding_key:'test_phone',business:{keyword:'输入漂移',max_candidates:1}}})).rejects.toMatchObject({code:'foundation_idempotency_conflict'});
 await expect(submit(input,{...source,notionTenantId:'other'})).rejects.toMatchObject({code:'foundation_idempotency_conflict'});
},30000);

it.each(['production','staging:'+'b'.repeat(40)])('B站只读任务在%s用同一原生清单交付 Activity 和规范 Step',async environment=>{
 const source='android_bilibili_verify_existing',machine_id='xian-m4',bvid='BV1cLpG6cEHH';
 fixture=await foundationHttpFixture({workflowKey:source,releaseTarget:machine_id,readonlyVerification:true});
 const archivedRepoRevision=environment.startsWith('staging:')?'c'.repeat(40):undefined;
 const {registration,release}=await fixture.publish({environment,archivedRepoRevision});
 const gate=(await fixture.request('/releases/'+release.id+'/gate')).body;
 const request={workflow_id:registration.workflow_id,release_id:release.id,observation_id:gate.current_observation_id,bvid};
 const path='/workflow-foundation/standalone';
 const admit=(body=request,options)=>fixture.request(path+'/bilibili-verify-existing',body,options);
 expect((await admit(request,{auth:false})).status).toBe(401);
 expect((await admit({...request,bvid:'BV1cLpG6cEHJ'})).status).toBe(400);
 expect((await admit({...request,action:'publish'})).status).toBe(400);
 expect((await admit({...request,observation_id:randomUUID()})).status).toBe(409);
 let task;
 if(environment.startsWith('staging:')){
  const page_id=randomUUID(),tenant_id=randomUUID();
  const order={pageId:page_id,sourceDatabaseId:ENGLISH_TASKS_DB,sourceTenantId:'default',
   binding:{...request,page_id,tenant_id,source_tenant_id:'default'}};
  const dispatch=()=>dispatchNotionBilibili(fixture.pool,order);
  const pair=await Promise.all([dispatch(),dispatch()]);
  expect(pair[1].taskId).toBe(pair[0].taskId);
  task=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[pair[0].taskId])).rows[0];
  expect(task).toMatchObject({tenant_id,payload:{notion_page_id:page_id}});
  expect((await admit()).status).toBe(409);
 }else{
  const pair=await Promise.all([admit(),admit()]);
  expect(pair.map(r=>r.status).sort()).toEqual([200,201]);
  task=pair[0].body.task;
  expect(pair[1].body.task.id).toBe(task.id);
 }
 expect(task.payload).toMatchObject({source,workflow_key:source,scope:{workflow_key:source,bvid,operation:'verify_existing',environment}});
 const expectedPath=task.payload.workflow_definition.expected_path;
 expect(expectedPath).toHaveLength(2);
 expect(expectedPath[1]).toEqual({...expectedPath[0],step_id:task.payload.scope.step_id});
 expect(task.payload.scope.step_id).toMatch(/^[a-f0-9-]{36}$/);
 expect((await fixture.request('/workflow-foundation/claim',{machine_id,task_id:task.id})).body).toEqual({job:null});
 const claim=(machine_id,sources,task_id)=>fixture.request(path+'/claim',{machine_id,sources,task_id});
 expect((await claim(machine_id)).body).toEqual({job:null});
 expect((await claim(machine_id,[source])).status).toBe(400);
 expect((await claim(machine_id,[source],randomUUID())).body).toEqual({job:null});
 expect((await claim('mmv',[source],task.id)).body).toEqual({job:null});
 const claims=await Promise.all([claim(machine_id,[source],task.id),claim(machine_id,[source],task.id)]);
 const job=claims.find(value=>value.body.job)?.body.job;
 expect(claims.filter(value=>value.body.job)).toHaveLength(1);
 expect(job).toMatchObject({task_id:task.id,workflow_key:source,release_id:release.id,input:{scope:task.payload.scope,skill:task.payload.skill}});
 const definition={...job.definition,actor:job.claimer,attempt_key:task.id+':1'};
 const startBody={task_id:task.id,claimer:job.claimer,claimed_at:job.claimed_at,definition,standalone:job.input};
 const start=body=>fixture.request('/runs/'+job.run_id+'/start-skill',body);
 expect((await start({...startBody,standalone:{...job.input,scope:{...job.input.scope,bvid:'BV1cLpG6cEHJ'}}})).status).toBe(409);
 const started=await start(startBody);
 expect(started.status,JSON.stringify(started.body)).toBe(201);
 const finish=receipt=>fixture.request(path+'/finish',{machine_id,receipt});
 const receipt={task_id:task.id,run_id:job.run_id,status:'completed',summary:'原生确认本人私密作品正常播放',evidence:[]};
 const manifest={observation:{protocol:'bilibili-verify-existing/v1',run_id:job.run_id,source_run_id:'rpa-white-bili-uid-693d858279ad',
  owner:job.run_id,profile:'yueshengyun-work',serial:'e6c7ef34',bvid,owner_uid:'3546824935738234',
  title:'傍晚的颜色，慢一点也很好',visibility:'private',duration_seconds:10,outward_actions:0},
  files:Object.fromEntries(['account','author','detail','editor','settings','player'].map(key=>[key,{path:key+(key==='player'?'.png':'.xml'),sha256:'c'.repeat(64)}]))};
 receipt.evidence=['sha256:'+digest(manifest)];
 expect((await finish(receipt)).status).toBe(409);
 const observedAt=new Date().toISOString();
 const attest=proof=>fixture.request(path+'/attest-bilibili-verify-existing',{machine_id,task_id:task.id,run_id:job.run_id,
  started_at:observedAt,ended_at:observedAt,manifest:proof});
 expect((await attest({...manifest,observation:{...manifest.observation,outward_actions:1}})).status).toBe(400);
 let ran=0,closed=0;
 const saved=[],sent=[];
 const execution=await runStandaloneWorkerOnce({machineId:machine_id,sources:[source],taskId:task.id,
  request:async(action,body)=>{
   if(action==='claim'){
    expect(body).toEqual({machine_id,sources:[source],task_id:task.id});
    return {job};
   }
   return (await fixture.request(path+'/'+action,body)).body;
  },
  receipts:{pending:async()=>null,save:async value=>saved.push(value),sent:async value=>sent.push(value)},
  provider:async()=>({
   startHost:async()=>({connectionPath:'/scratch/provider.sock',close:async()=>{
    closed++;
    return {task_id:task.id,run_id:job.run_id,local_released:true,central_released:true,native_return_unknown:false};
   }}),
   runAgent:async()=>{ran++;},
   verifyBusiness:async()=>{
    expect((await attest(manifest)).body).toEqual({attested:true,evidence:receipt.evidence[0]});
    expect((await attest(manifest)).body).toEqual({attested:true,evidence:receipt.evidence[0]});
    expect((await finish({...receipt,evidence:['sha256:'+'0'.repeat(64)]})).status).toBe(409);
    return {summary:receipt.summary,evidence:receipt.evidence};
   },
  }),
 });
 expect(execution).toEqual({status:'completed'});
 expect([ran,closed]).toEqual([1,1]);
 expect(saved).toEqual([receipt]);
 expect(sent).toEqual([receipt]);
 expect((await finish(receipt)).body).toEqual({status:'completed'});
 const tasks=(await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[task.id])).rows;
 expect(tasks).toMatchObject([{status:'completed',result:{bilibili_verification:{manifest},standalone_receipt:receipt}}]);
 expect(tasks[0].result.handoff).toBeUndefined();
 const runs=(await fixture.pool.query('SELECT status,ended_at,run_id FROM task_runs WHERE task_id=$1',[task.id])).rows;
 expect(runs).toMatchObject([{status:'success',run_id:job.run_id,ended_at:expect.any(Date)}]);
 const reconciliation=await fixture.request('/runs/'+job.run_id+'/reconciliation');
 expect(reconciliation.body).toMatchObject({business_outcome:'pass',evidence_status:'verified',span_count:2,expected_count:2,gaps:[]});
 if(task.payload.notion_page_id){
  const page=task.payload.notion_page_id;
  const {rows}=await fixture.pool.query(PUSH_QIUMI_QUERY);
  const order=rows.find(row=>row.id===task.id);
  expect(order).toMatchObject({en_page_id:page,status:'completed'});
  let receiptBlock;
  const notion=vi.fn(async(_token,path,method,body)=>{
   if(method==='GET'&&path===`/pages/${page}`)return {properties:{Status:{status:{name:'Delegated'}}}};
   if(method==='PATCH'&&path===`/blocks/${page}/children`)receiptBlock={...body.children[0],id:'receipt-block'};
   const results=path.startsWith('/blocks/receipt-block/children?')?receiptBlock.toggle.children
    : path.startsWith(`/blocks/${page}/children?`)&&receiptBlock?[receiptBlock]:[];
   return {results,has_more:false};
  });
  expect(await pushEnglishTask('fixture',order,notion)).toBe('pushed');
  expect(notion).toHaveBeenCalledWith('fixture',`/pages/${page}`,'PATCH',{properties:{Status:{status:{name:'Done'}}}});
  expect(JSON.stringify(notion.mock.calls)).toContain(job.run_id);
  expect(JSON.stringify(notion.mock.calls)).toContain(receipt.evidence[0]);
 }
 const spans=(await fixture.pool.query('SELECT run_id,step_id,evidence,outcome,started_at FROM spans WHERE run_id=$1 ORDER BY step_id NULLS FIRST',[job.run_id])).rows;
 expect(spans).toMatchObject([
  {step_id:null,outcome:'pass',evidence:{manifest_sha256:receipt.evidence[0]}},
  {step_id:task.payload.scope.step_id,outcome:'pass',evidence:{manifest_sha256:receipt.evidence[0],observed:1}},
 ]);
 const steps=(await fixture.pool.query('SELECT id,key,readback FROM steps WHERE id=$1',[task.payload.scope.step_id])).rows;
 expect(reconcileSteps({steps,spans:[spans[1]],runsWanted:1,requiredGreen:1})).toMatchObject({
  verdict:'converged',runs:[{run_id:job.run_id,steps:[{step_id:task.payload.scope.step_id,status:'verified'}]}],issues:[],
 });
},30000);

it.each([null,'unrelated_step'])('B站拒绝缺失或错误的规范私密播放 Step %s',async verificationStep=>{
 const source='android_bilibili_verify_existing';
 fixture=await foundationHttpFixture({workflowKey:source,releaseTarget:'xian-m4',readonlyVerification:true,verificationStep});
 const {registration,release}=await fixture.publish({environment:'production'});
 const gate=(await fixture.request('/releases/'+release.id+'/gate')).body;
 const body={workflow_id:registration.workflow_id,release_id:release.id,observation_id:gate.current_observation_id,bvid:'BV1cLpG6cEHH'};
 const response=await fixture.request('/workflow-foundation/standalone/bilibili-verify-existing',body);
 expect(response).toMatchObject({status:409,body:{error:'bilibili_verification_release_invalid'}});
},30000);

it('B站候选与生产各限一单，候选环境必须完全匹配冻结来源 SHA',async()=>{
 const source='android_bilibili_verify_existing',machine_id='xian-m4';
 fixture=await foundationHttpFixture({workflowKey:source,releaseTarget:machine_id,readonlyVerification:true});
 const candidate='staging:'+'b'.repeat(40);
 const path='/workflow-foundation/standalone/bilibili-verify-existing';
 const intake=async environment=>{
  const {registration,release}=await fixture.publish({environment});
  const gate=(await fixture.request('/releases/'+release.id+'/gate')).body;
  return {workflow_id:registration.workflow_id,release_id:release.id,observation_id:gate.current_observation_id,bvid:'BV1cLpG6cEHH'};
 };
 for(const environment of ['staging','staging:'+'a'.repeat(40)]){
  expect((await fixture.request(path,await intake(environment))).status).toBe(409);
 }
 const stage=await intake(candidate);
 const accepted=await fixture.request(path,stage);
 expect(accepted.status,JSON.stringify(accepted.body)).toBe(201);
 expect(accepted.body.task.payload.scope).toMatchObject({environment:candidate,source_commit:'b'.repeat(40)});
 expect((await fixture.request(path,stage)).body.task.id).toBe(accepted.body.task.id);
 expect((await fixture.request(path,await intake(candidate))).status).toBe(409);
 const production=await intake('production');
 const active=await fixture.request(path,production);
 expect(active.status).toBe(201);
 expect(active.body.task.id).not.toBe(accepted.body.task.id);
 expect(active.body.task.payload.scope.environment).toBe('production');
 expect((await fixture.request(path,production)).body.task.id).toBe(active.body.task.id);
 const rows=(await fixture.pool.query("SELECT id FROM tasks WHERE payload->>'source'=$1",[source])).rows;
 expect(rows).toHaveLength(2);
},30000);

it.each([
 ['101','douyin_video_discovery','关键词：真实事务验收\n候选上限：1'],
 ['102','douyin_video_processing','来源运行：accepted-discovery-101'],
 ['103','douyin_comment_scoring','来源运行：accepted-collection-102'],
])('真实英语 Tasks %s 授权来源与目标租户分离，同页并发仍只有一个目标 task',async(stage,workflowKey,fields)=>{
 fixture=await foundationHttpFixture({workflowKey,releaseTarget:'mmv',directInput:true});
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID(), tenantId=randomUUID();
 const opts={stage,pageId,title:'隔离悦升'+stage,body:'公司：悦升\n'+fields,
  tenantId:'default',sourceDatabaseId:ENGLISH_TASKS_DB,bindings:{悦升:{source_tenant_id:'default',tenant_id:tenantId,
   ...(stage==='101'?{}:{source_tenant_stage:stage}),
   workflow_id:registration.workflow_id,release_id:release.id,binding_key:'approved-'+stage}}};
 const submit=(request=opts)=>dispatchNotionLeadgen(fixture.pool,request);
 const [first,second]=await Promise.all([submit(),submit()]);
 expect(second.taskId).toBe(first.taskId);
 await expect(submit({...opts,bindings:{悦升:{...opts.bindings.悦升,tenant_id:randomUUID()}}}))
  .rejects.toMatchObject({code:'foundation_idempotency_conflict'});
 const rows=(await fixture.pool.query("SELECT id,tenant_id,status,payload FROM tasks WHERE payload->>'notion_page_id'=$1",[pageId])).rows;
 expect(rows).toEqual([expect.objectContaining({id:first.taskId,tenant_id:tenantId,status:'queued',
  payload:expect.objectContaining({source:'notion_leadgen_'+stage,notion_page_id:pageId})})]);
 expect((await fixture.pool.query('SELECT count(*)::int AS count FROM task_runs WHERE task_id=$1',[first.taskId])).rows[0].count).toBe(0);
},30000);

it.each([
 ['101','douyin_video_discovery','关键词：验收'],
 ['102','douyin_video_processing','来源运行：accepted-discovery-101'],
])('Notion %s 使用受信发布目标在实体 M4 派单和领单',async(stage,workflowKey,fields)=>{
 fixture=await foundationHttpFixture({workflowKey,releaseTarget:'xian-m4',directInput:true});
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID(),tenantId=randomUUID();
 const request={stage,pageId,title:'实体 M4 验收',body:'公司：悦升\n'+fields,tenantId:'default',sourceDatabaseId:ENGLISH_TASKS_DB,
  bindings:{悦升:{source_tenant_id:'default',tenant_id:tenantId,...(stage==='101'?{}:{source_tenant_stage:stage}),
   workflow_id:registration.workflow_id,release_id:release.id,binding_key:'approved-'+stage}}};
 const {taskId}=await dispatchNotionLeadgen(fixture.pool,request);
 const replay=await dispatchNotionLeadgen(fixture.pool,request);
 expect(replay.taskId).toBe(taskId);
 const task=(await fixture.pool.query('SELECT tenant_id,payload FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(task).toMatchObject({tenant_id:tenantId,payload:{notion_page_id:pageId,source:'notion_leadgen_'+stage,
  foundation_request:{machine_id:'xian-mac-m4'},workflow_definition:{release_id:release.id}}});
 const claim=machine_id=>fixture.request('/workflow-foundation/standalone/claim',{machine_id,sources:['notion_leadgen_'+stage]});
 expect((await claim('us-mac-m4')).body).toEqual({job:null});
 const receipts=await Promise.all([claim('xian-mac-m4'),claim('xian-mac-m4')]);
 const jobs=receipts.flatMap(result=>result.body.job?[result.body.job]:[]);
 expect(jobs).toHaveLength(1);
 expect(jobs[0]).toMatchObject({task_id:taskId,machine_id:'xian-mac-m4',release_id:release.id});
 const job=jobs[0];
 const sourceCommit='b'.repeat(40);
 const started=await fixture.request('/runs/'+job.run_id+'/start-skill',{
  task_id:taskId,claimer:job.claimer,claimed_at:job.claimed_at,
  definition:{...job.definition,attempt_key:taskId+':1',actor:job.claimer},
  standalone:{
   scope:{workflow_key:workflowKey,source_commit:sourceCommit,approved_keywords:stage==='101'?['验收']:[],limit:1,
    ...(stage==='102'?{source_run:'accepted-discovery-101'}:{}),
    company:{company_id:randomUUID(),tenant_id:tenantId,version:1,policy_id:'fixture'}},
   skill:{name:'douyin-leadgen-direct',version:'1.0.0',source_commit:sourceCommit,path:'skill/SKILL.md',sha256:'b'.repeat(64)},
  },
 });
 expect(started.status,JSON.stringify(started.body)).toBe(201);
 expect(started.body.task_run_id).toBeTruthy();
},30000);

function outreachFixtureAuthorization({taskId,tenantId,order}) {
 const scope={schema_version:1,record_id:order,comment_id:randomUUID(),company_id:randomUUID(),source_run:'source-102',
  mark_run:'source-103',target_douyin_id:'fixture-recipient',line_key:'yuesheng',profile:'registered-phone',serial:'registered-serial'};
 const approval={protocol:'standalone-outreach-approval/v1',task_id:taskId,record_id:order,sender_douyin_id:'fixture-sender',
  target_douyin_id:scope.target_douyin_id,message_sha256:'d'.repeat(64),expires_at:new Date(Date.now()+60000).toISOString()};
 return {standalone_outreach_order:{tenant_id:tenantId,scope},standalone_outreach_approval:approval};
}

it('104 原订单只能由同租户的受信 M4 发布领取',async()=>{
 const workflowKey='douyin_lead_outreach', stage='104', order='recFixtureOrder';
 fixture=await foundationHttpFixture({workflowKey,releaseTarget:'xian-m4',directInput:true});
 const {registration,release}=await fixture.publish();
 const pageId=randomUUID(),tenantId=randomUUID();
 const binding={tenant_id:tenantId,workflow_id:registration.workflow_id,release_id:release.id,binding_key:'registered-outreach'};
 const request={stage,pageId,title:'实体设备 104 原订单验收',body:'公司：悦升\n原订单：'+order,tenantId,
  sourceDatabaseId:ENGLISH_TASKS_DB,bindings:{悦升:binding}};
 await expect(dispatchNotionLeadgen(fixture.pool,{...request,tenantId:'default',
  bindings:{悦升:{...binding,source_tenant_id:'default',source_tenant_stage:stage}}}))
  .rejects.toMatchObject({code:'notion_leadgen_binding_unavailable'});
 const {taskId}=await dispatchNotionLeadgen(fixture.pool,request);
 expect((await dispatchNotionLeadgen(fixture.pool,request)).taskId).toBe(taskId);
 const claim=machine_id=>fixture.request('/workflow-foundation/standalone/claim',{machine_id,sources:['notion_leadgen_104']});
 expect((await claim('us-mac-m4')).body).toEqual({job:null});
 expect((await claim('xian-mac-m4')).body).toEqual({job:null});
 const {standalone_outreach_order:{scope},standalone_outreach_approval:approval}=outreachFixtureAuthorization({taskId,tenantId,order});
 const qualify=(tenant,approved)=>fixture.pool.query('UPDATE tasks SET result=$2 WHERE id=$1',[taskId,{
  standalone_outreach_order:{tenant_id:tenant,scope},standalone_outreach_approval:approved,
 }]);
 await qualify(randomUUID(),approval);
 expect((await claim('xian-mac-m4')).body).toEqual({job:null});
 await qualify(tenantId,{...approval,target_douyin_id:'wrong-recipient'});
 expect((await claim('xian-mac-m4')).body).toEqual({job:null});
 await qualify(tenantId,{...approval,expires_at:new Date(0).toISOString()});
 expect((await claim('xian-mac-m4')).body).toEqual({job:null});
 const route='/workflow-foundation/standalone/outreach/authorize';
 const intent={task_id:taskId,tenant_id:tenantId,scope,approval};
 expect((await fixture.request(route,intent,{auth:false})).status).toBe(401);
 expect((await fixture.request(route,{...intent,tenant_id:randomUUID()})).status).toBe(409);
 expect((await fixture.request(route,{...intent,approval:{...approval,target_douyin_id:'wrong-recipient'}})).status).toBe(409);
 await fixture.pool.query('UPDATE tasks SET result=NULL WHERE id=$1',[taskId]);
 const authorized=await fixture.request(route,intent);
 expect(authorized.status,JSON.stringify(authorized.body)).toBe(201);
 expect((await fixture.request(route,intent)).status).toBe(200);
 expect((await fixture.request(route,{...intent,approval:{...approval,message_sha256:'e'.repeat(64)}})).status).toBe(409);
 const claimed=await claim('xian-mac-m4');
 expect(claimed.status,JSON.stringify(claimed.body)).toBe(200);
 expect(claimed.body.job).toMatchObject({task_id:taskId,tenant_id:tenantId,machine_id:'xian-mac-m4',release_id:release.id,
  workflow_key:workflowKey,input:{binding_key:'registered-outreach',business:{order_id:order}},
  outreach_scope:{...scope,run_tag:claimed.body.job.run_id},outreach_approval:approval});
 expect((await claim('xian-mac-m4')).body).toEqual({job:null});
 expect((await fixture.pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[taskId])).rows[0].n).toBe(0);
},30000);

it.each([
 ['103','douyin_comment_scoring',{source_run:'collection-source'}],
])('Notion %s 保持在 Mac Studio 的评分执行范围',async(stage,workflowKey,business)=>{
 fixture=await foundationHttpFixture({workflowKey,releaseTarget:'xian-m4',directInput:true});
 const {registration,release}=await fixture.publish();
 const notionPageId=randomUUID();
 await expect(createFoundationTask(fixture.pool,{
  workflow_id:registration.workflow_id,release_id:release.id,input:{binding_key:'test_phone',business},
  idempotency_key:'notion-'+stage+':'+notionPageId,
 },{notionPageId,notionTenantId:'tenant-fixture',notionWorkflowKey:workflowKey}))
  .rejects.toMatchObject({code:'standalone_release_target_invalid'});
 expect((await fixture.pool.query("SELECT id FROM tasks WHERE payload->>'notion_page_id'=$1",[notionPageId])).rows).toEqual([]);
},30000);

it.each([
 ['101','douyin_video_discovery',{keyword:'验收',max_candidates:1},['验收']],
 ['102','douyin_video_processing',{source_run:'discovery-source-1'},[]],
 ['103','douyin_comment_scoring',{source_run:'comment-source-1'},[]],
 ['104','douyin_lead_outreach',{order_id:'recFixtureOrder'},[]],
])('Notion %s 单只可由登记该流程的直执行宿主领取，可信终态回原页',async(stage,workflowKey,business,approvedKeywords)=>{
 fixture=await foundationHttpFixture({workflowKey,releaseTarget:'mmv',directInput:true});
 const {registration,release}=await fixture.publish();
 const notionPageId=randomUUID();
 const {task}=await createFoundationTask(fixture.pool,{
  workflow_id:registration.workflow_id,release_id:release.id,input:{binding_key:'test_phone',business},
  idempotency_key:`notion-${stage}:${notionPageId}`
 },{notionPageId,notionTenantId:'tenant-fixture',notionWorkflowKey:workflowKey});
 if(stage==='103')await fixture.pool.query(`UPDATE tasks SET task_type='workflow_dispatch',status='blocked',
  payload=jsonb_build_object('source','notion_leadgen_101'),result=jsonb_build_object('standalone_claim',jsonb_build_object('machine_id','us-mac-m4'))
  WHERE id=(SELECT id FROM tasks WHERE id<>$1 ORDER BY created_at LIMIT 1)`,[task.id]);
 expect((await fixture.request('/workflow-foundation/claim',{machine_id:'us-mac-m4',task_id:task.id})).body).toEqual({job:null});
 expect((await fixture.request('/workflow-foundation/standalone/claim',{machine_id:'other'})).body).toEqual({job:null});
 if(stage!=='101')expect((await fixture.request('/workflow-foundation/standalone/claim',{machine_id:'us-mac-m4'})).body).toEqual({job:null});
 const take=()=>fixture.request('/workflow-foundation/standalone/claim',{machine_id:'us-mac-m4',sources:[`notion_leadgen_${stage}`]});
 if(stage==='104')await fixture.pool.query('UPDATE tasks SET result=$2 WHERE id=$1',
  [task.id,outreachFixtureAuthorization({taskId:task.id,tenantId:'tenant-fixture',order:business.order_id})]);
 const pair=await Promise.all([take(),take()]);
 const jobs=pair.map(value=>value.body.job).filter(Boolean);
 expect(jobs,JSON.stringify(pair)).toHaveLength(1);
 const job=jobs[0];
 expect(job).toMatchObject({task_id:task.id,machine_id:'us-mac-m4',release_id:release.id});
 const receipt={task_id:task.id,run_id:job.run_id,status:'completed',summary:'隔离读回成功',evidence:['fixture:readback']};
 const finish=()=>fixture.request('/workflow-foundation/standalone/finish',{machine_id:'us-mac-m4',receipt});
 expect((await finish()).body.error).toBe('standalone_run_unconfirmed');
 const sourceCommit='b'.repeat(40);
 const startBody={
  task_id:task.id,claimer:job.claimer,claimed_at:job.claimed_at,
  definition:{...job.definition,attempt_key:task.id+':1',actor:job.claimer},
  standalone:{
   scope:{workflow_key:workflowKey,source_commit:sourceCommit,approved_keywords:approvedKeywords,
    limit:1,...(stage==='101'?{}:business),company:{company_id:job.outreach_scope?.company_id??randomUUID(),tenant_id:randomUUID(),version:1,policy_id:'fixture'},
    ...(stage==='104'?{task_id:task.id,run_tag:job.run_id,profile:job.outreach_scope.profile,
     serial:job.outreach_scope.serial,line:job.outreach_scope.line_key,expected_account:job.outreach_approval.sender_douyin_id,
     outreach_scope:job.outreach_scope,outreach_approval:job.outreach_approval}:{})},
   skill:{name:'douyin-leadgen-direct',version:'1.0.0',source_commit:sourceCommit,path:'skill/SKILL.md',sha256:'b'.repeat(64)},
  }
 };
 const start=body=>fixture.request('/runs/'+job.run_id+'/start-skill',body);
 if(stage==='104'){
  const scope=startBody.standalone.scope;
  for(const change of [
   {outreach_approval:undefined},
   {outreach_approval:{...scope.outreach_approval,message_sha256:'e'.repeat(64)}},
   {outreach_scope:{...scope.outreach_scope,target_douyin_id:'different-target'}},
   {expected_account:'different-sender'},
  ])expect((await start({...startBody,standalone:{...startBody.standalone,scope:{...scope,...change}}})).status).toBe(409);
 }
 expect((await start({...startBody,standalone:{...startBody.standalone,scope:{...startBody.standalone.scope,limit:2}}})).status).toBe(409);
 if(stage!=='101')expect((await start({...startBody,standalone:{...startBody.standalone,scope:{...startBody.standalone.scope,[Object.keys(business)[0]]:'drift'}}})).status).toBe(409);
 let localReceipt, modelCalls=0;
 const finished=await runStandaloneWorkerOnce({
  machineId:job.machine_id,
  request:async(action,body)=>action==='claim'?{job}:(await fixture.request('/workflow-foundation/standalone/finish',body)).body,
  provider:async incoming=>{
   expect(incoming).toEqual(job);
   return {
    startHost:async()=>{
     const started=await start(startBody);
     expect(started.status,JSON.stringify(started.body)).toBe(201);
     const binding=started.body.binding;
     const identity={
      protocol:'codex-exec-v1',task_id:task.id,run_id:job.run_id,machine_id:job.machine_id,claimer:job.claimer,
      claimed_at:job.claimed_at,profile_sha256:'a'.repeat(64),skill:startBody.standalone.skill,
      company:startBody.standalone.scope.company,approved_keywords:approvedKeywords,task_run_id:started.body.task_run_id,
      scope_sha256:digest({...startBody.standalone.scope,task_id:task.id}),
      run_binding:{run_binding_id:binding.id,workflow_id:binding.workflow_id,workflow_definition_version_id:binding.workflow_definition_version_id,attempt_key:binding.attempt_key,activities:Object.fromEntries(
       release.payload.workflows[0].payload.activities.map(a=>[a.slot_key,{reference_id:a.reference_id,activity_id:a.activity_id,activity_definition_version_id:a.activity_version_id}])
      )},
     };
     const attest=identity=>fixture.request('/workflow-foundation/standalone/attest',{machine_id:job.machine_id,identity});
     expect((await attest({...identity,scope_sha256:'0'.repeat(64)})).status).toBe(409);
     expect((await attest(identity)).body).toEqual({attested:true});
     return {connectionPath:'fixture:socket',close:async()=>({
      task_id:job.task_id,run_id:job.run_id,local_released:true,central_released:true,native_return_unknown:false
     })};
    },
    runAgent:async()=>{modelCalls++;},
    verifyBusiness:async()=>({summary:receipt.summary,evidence:receipt.evidence}),
   };
  },
  receipts:{pending:async()=>null,save:async value=>{localReceipt=value;},sent:async()=>{}},
 });
 expect(finished).toEqual({status:'completed'});
 expect(localReceipt).toEqual(receipt);
 expect(modelCalls).toBe(1);
 expect((await finish()).body).toEqual({status:'completed'});
 const row=(await fixture.pool.query('SELECT status,payload,result FROM tasks WHERE id=$1',[task.id])).rows[0];
 expect(row).toMatchObject({status:'completed',payload:{source:`notion_leadgen_${stage}`,notion_page_id:notionPageId},result:{standalone_receipt:receipt}});
},30000);

it('自动暂停的原工单恢复到相同冻结发布，只生成一个运行，人工暂停和在途任务保持原状',async()=>{
 fixture=await foundationHttpFixture();
 const {registration,release}=await fixture.publish();
 const submit=async(key)=>(await fixture.request('/workflow-foundation/tasks',{
  workflow_id:registration.workflow_id,release_id:release.id,input:{label:key},idempotency_key:key
 })).body.task.id;
 const taskId=await submit('recover-original'),manual=await submit('operator-paused'),running=await submit('already-claimed');
 const originalJob=(await fixture.request('/workflow-foundation/claim',{machine_id:'fixture-host',task_id:running})).body.job;
 expect(originalJob.run_id).toBeTruthy();
 await fixture.pool.query("UPDATE tasks SET status='paused',error_message='operator_pause' WHERE id=$1",[manual]);
 const original=(await fixture.pool.query('SELECT payload FROM tasks WHERE id=$1',[taskId])).rows[0].payload;
 expect((await fixture.pool.query(buildPauseLowPriorityQuery(),[['P0','P1','P2','P3'],['api'],'escalation_graceful_degrade',[]])).rows.map(r=>r.id)).toEqual([taskId]);
 const claim=()=>fixture.request('/workflow-foundation/claim',{machine_id:'fixture-host',task_id:taskId});
 expect((await claim()).body).toEqual({job:null});
 expect(await recoverPausedFoundationTasks(fixture.pool,'graceful_degrade')).toBe(0);
 const repeats=await Promise.all([
  recoverPausedFoundationTasks(fixture.pool,'auto_recovery'),
  recoverPausedFoundationTasks(fixture.pool,'auto_recovery')
 ]);
 expect(repeats.sort()).toEqual([0,1]);
 const rows=(await fixture.pool.query('SELECT id,status,payload,result,status_history FROM tasks WHERE id=ANY($1::uuid[])',[[taskId,manual,running]])).rows;
 const byId=Object.fromEntries(rows.map(row=>[row.id,row]));
 expect(byId[taskId]).toMatchObject({status:'queued',payload:original});
 expect(byId[taskId].status_history.at(-1)).toMatchObject({from:'paused',to:'queued',source:'foundation_preclaim_recovery'});
 expect(byId[manual].status).toBe('paused');
 expect(byId[running]).toMatchObject({status:'in_progress',result:{foundation_runner:{run_id:originalJob.run_id}}});
 const [a,b]=await Promise.all([claim(),claim()]);
 expect(a.body.job.definition.release_id).toBe(release.id);
 expect(a.body.job.task_id).toBe(taskId);
 expect(b.body.job.run_id).toBe(a.body.job.run_id);
 expect((await fixture.pool.query('SELECT run_id FROM task_runs WHERE task_id=$1',[taskId])).rows).toEqual([{run_id:a.body.job.run_id}]);
},30000);

it('无部署观测和暂停定义拒绝派单，同机其他Workflow发布不撤销现有版本',async()=>{
 fixture=await foundationHttpFixture();
 const {registration,release,spec}=await fixture.publish({observe:false});
 const input={workflow_id:registration.workflow_id,release_id:release.id,input:{label:'准入'},idempotency_key:'gate'};
 expect((await fixture.request('/workflow-foundation/tasks',input)).body.error).toBe('foundation_release_not_ready');
 const observation={event_key:'first',attempt_key:'first',environment:'scratch',target:spec.target,components:spec.components,collector:'fixture-collector',observed_at:new Date().toISOString(),evidence_ref:'fixture:isolated-gate-protocol'};
 expect((await fixture.request(`/releases/${release.id}/observations`,observation)).status).toBe(201);
 await fixture.pool.query("UPDATE workflows SET status='paused' WHERE id=$1",[registration.workflow_id]);
 expect((await fixture.request('/workflow-foundation/tasks',input)).body.error).toBe('foundation_workflow_not_active');
 await fixture.pool.query("UPDATE workflows SET status='active' WHERE id=$1",[registration.workflow_id]);
 // 同一个真实数据库、同一machine，另一个Workflow目标的观测不能覆盖首目标。
 const other=await fixture.request('/releases',{...fixture.releaseInput,release_key:'other-workflow',target:'fixture-host/other_workflow'});
 expect(other.status,JSON.stringify(other.body)).toBe(201);
 expect((await fixture.request(`/releases/${other.body.release.id}/observations`,{...fixture.observationInput,target:'fixture-host/other_workflow'})).status).toBe(201);
 expect((await fixture.request(`/releases/${release.id}/gate`)).body.deployed).toBe(true);
 expect((await fixture.request('/workflow-foundation/tasks',input)).status).toBe(201);
},30000);

it('冻结Profile字节漂移在执行前失败，原Task/Run收口且无副作用',async()=>{
 fixture=await foundationHttpFixture();const {registration,release}=await fixture.publish();
 const created=await fixture.request('/workflow-foundation/tasks',{workflow_id:registration.workflow_id,release_id:release.id,input:{label:'漂移'},idempotency_key:'drift'});
 expect(created.status).toBe(201);const taskId=created.body.task.id;
 fs.appendFileSync(path.join(fixture.bundle,'profile.json'),' ');
 expect((await fixture.worker(taskId).done).code).toBe(0);
 const task=(await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(task.status).toBe('failed');expect(task.result.foundation_reconciliation.dbos_status).toBe('NOT_STARTED');
 expect((await fixture.pool.query('SELECT status FROM task_runs WHERE task_id=$1',[taskId])).rows).toEqual([{status:'failed'}]);
 expect(fs.existsSync(path.join(fixture.stateRoot,task.result.foundation_runner.run_id,'bundle','prepare.effects'))).toBe(false);
},30000);

it.each([['host-kill','completed'],['unknown-readback','blocked']])('宿主中断%s：原Run恢复、业务副作用不重做，未知结果不得伪成功',async(scenario,status)=>{
 const playbook={schema_version:1,content:'先核对base=21，再交出answer=42；恢复只读回。'};
 fixture=await foundationHttpFixture({scenario,playbook});const {registration,release}=await fixture.publish();
 const created=await fixture.request('/workflow-foundation/tasks',{workflow_id:registration.workflow_id,release_id:release.id,input:{label:scenario},idempotency_key:scenario});
 expect(created.status).toBe(201);const taskId=created.body.task.id,worker=fixture.worker(taskId);
 const task=await until(async()=>(await fixture.pool.query('SELECT result FROM tasks WHERE id=$1',[taskId])).rows[0],row=>Boolean(row.result?.foundation_runner?.run_id));
 const run=task.result.foundation_runner.run_id,dir=path.join(fixture.stateRoot,run),workspace=path.join(dir,'bundle');
 await until(()=>fs.existsSync(path.join(workspace,'fault-window')),Boolean);
 const state=JSON.parse(fs.readFileSync(path.join(dir,'result.json.supervisor.json'),'utf8'));
 expect(processState.sameProcess(state.child.pid,state.child.birth)).toBe(true);
 process.kill(state.child.pid,'SIGKILL');
 const done=await worker.done;expect(done,JSON.stringify(done)).toMatchObject({code:0});
 const final=(await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId])).rows[0];
 expect(final.status,JSON.stringify(final.result.foundation_reconciliation)).toBe(status);
 expect(final.result.foundation_runner.run_id).toBe(run);
 expect(final.result.foundation_runner.run.playbook).toEqual(playbook);
 const frozen=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8')).run;
 expect(frozen).toEqual(final.result.foundation_runner.run);
 expect((await fixture.pool.query('SELECT run_id,status FROM task_runs WHERE task_id=$1',[taskId])).rows).toEqual([{run_id:run,status:status==='completed'?'success':'failed'}]);
 expect(fs.readFileSync(path.join(workspace,'prepare.effects'),'utf8')).toBe('x');
 expect(JSON.parse(fs.readFileSync(path.join(dir,'result.json.supervisor.json'),'utf8')).starts).toBe(2);
 if(status==='completed')expect(JSON.parse(fs.readFileSync(path.join(workspace,'double.json'),'utf8')).result.outputs.answer).toBe(42);
 else{
  expect(fs.existsSync(path.join(workspace,'double.effects'))).toBe(false);
  const before=(await fixture.pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[taskId])).rows[0];
  expect((await unblockTask(taskId,{db:fixture.pool})).success).toBe(false);
  expect((await fixture.pool.query('SELECT status,claimed_by,result FROM tasks WHERE id=$1',[taskId])).rows[0]).toEqual(before);
 }
},90000);

it.each([['input',{label:7},null,'foundation_input_schema_mismatch'],['key',{label:'合法'},'forged_workflow','foundation_definition_changed']])('首次claim重验%s，通用建单旁路不能创建Run',async(kind,input,key,code)=>{
 fixture=await foundationHttpFixture();const {registration,release}=await fixture.publish();
 const created=await fixture.request('/workflow-foundation/tasks',{workflow_id:registration.workflow_id,release_id:release.id,input:{label:'合法'},idempotency_key:'claim-guard'});
 expect(created.status).toBe(201);const taskId=created.body.task.id;
 // 等价于通用建单metadata绕过专用入口；仅修改本夹具私有schema中的queued任务。
 await fixture.pool.query("UPDATE tasks SET payload=payload||$2::jsonb WHERE id=$1",[taskId,JSON.stringify({workflow_input:input,...(key?{workflow_key:key}:{})})]);
 const claimed=await fixture.request('/workflow-foundation/claim',{machine_id:'fixture-host',task_id:taskId});
 expect(claimed.body.error).toBe(code);
 expect(claimed.status).toBe(kind==='input'?400:409);
 expect((await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows).toHaveLength(0);
 expect((await fixture.pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1',[taskId])).rows[0]).toEqual({status:'queued',claimed_by:null});
},30000);


async function activationFixture(){
 fixture=await foundationHttpFixture();
 const {registration,release}=await fixture.publish({environment:'production'});
 const id=registration.workflow_id;
 expect(id.startsWith('b1000000')).toBe(false);
 expect(fixture.key.startsWith('foundation_')).toBe(true);
 const {migrationTable}=await import('../fixtures/minimum-definition-schema.js');
 await fixture.pool.query(migrationTable('553_task_leases_device_pools.sql','task_leases'));
 const actor='fixture:runtime-owner';
 await fixture.pool.query("UPDATE tasks SET claimed_by=$2,claimed_at=NOW(),payload=$3 WHERE id=$1",[fixture.task,actor,{actor,workflow_runtime_scope:[id]}]);
 await fixture.pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,lease_seconds,lease_until) SELECT id,claimed_by,claimed_at,3600,NOW()+interval '1 hour' FROM tasks WHERE id=$1",[fixture.task]);
 await fixture.pool.query("UPDATE workflows SET status='paused' WHERE id=$1",[id]);
 const gate=(await fixture.request(`/releases/${release.id}/gate`)).body;
 const input={status:'active',actor,task_id:fixture.task,reason:'隔离协议启用验收',release_id:release.id,observation_id:gate.current_observation_id,workflow_definition_version_id:registration.current_definition_version_id,snapshot_sha256:release.payload.workflows[0].payload_sha256};
 const route=`/workflow-foundation/workflows/${id}/runtime-status`;
 return {registration,release,id,actor,input,route};
}

it('通用Foundation正式API：受控启用暂停版本后catalog ready并正常登记Task',async()=>{
 const {registration,release,id,actor,input,route}=await activationFixture();
 const database=(await fixture.pool.query('SELECT current_database() AS name,current_schema() AS schema')).rows[0];
 expect(database.name).toBe('cecelia_scratch');expect(database.schema).toBe(fixture.schema);
 expect((await fixture.request(route,input,{auth:false})).status).toBe(401);
 const request={workflow_id:id,release_id:release.id,input:{label:'正式启用后派单'},idempotency_key:'activation'};
 expect((await fixture.request('/workflow-foundation/tasks',request)).body.error).toBe('foundation_workflow_not_active');
 const activated=await fixture.request(route,input);
 expect(activated,JSON.stringify(activated)).toMatchObject({status:200,body:{workflow:{id,status:'active'}}});
 expect((await fixture.request('/workflow-foundation/catalog')).body.workflows.find(w=>w.release_id===release.id).status).toBe('ready');
 expect((await fixture.request('/workflow-foundation/tasks',request)).status).toBe(201);
 const events=await fixture.pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='foundation_runtime_status_changed'",[fixture.task]);
 expect(events.rows).toHaveLength(1);expect(events.rows[0].payload).toMatchObject({...input,workflow_id:id,prior_status:'paused'});
 expect((await fixture.request(route,{...input,status:'paused'})).body.workflow.status).toBe('paused');
},30000);


it('Foundation激活逐项拒绝坏治理和发布身份，漂移时仍允许有权暂停',async()=>{
 const {release,id,input,route}=await activationFixture();
 const current=(await fixture.pool.query('SELECT * FROM workflow_definition_versions WHERE id=$1',[input.workflow_definition_version_id])).rows[0];
 const originalTask=(await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[fixture.task])).rows[0];
 const deny=async (body=input)=>{
  const result=await fixture.request(route,body);
  expect(result.status,JSON.stringify(result)).toBeGreaterThanOrEqual(400);
  expect((await fixture.pool.query('SELECT status FROM workflows WHERE id=$1',[id])).rows[0].status).toBe('paused');
  expect((await fixture.pool.query("SELECT * FROM task_events WHERE event_type='foundation_runtime_status_changed'")).rows).toHaveLength(0);
  expect((await fixture.pool.query("SELECT * FROM tasks WHERE payload->>'commander_protocol'='commander-foundation-v1'")).rows).toHaveLength(0);
 };
 for(const bad of [{actor:'other'},{workflow_definition_version_id:fixture.task},{snapshot_sha256:'0'.repeat(64)},{observation_id:fixture.task},{release_id:fixture.task},{target:'other/key'},{profile:{}}])await deny({...input,...bad});
 for(const patch of [{actor:'other',workflow_runtime_scope:[id]},{actor:input.actor,workflow_runtime_scope:[]}]){
  await fixture.pool.query('UPDATE tasks SET payload=$2 WHERE id=$1',[fixture.task,patch]);await deny();
 }
 await fixture.pool.query('UPDATE tasks SET payload=$2 WHERE id=$1',[fixture.task,originalTask.payload]);
 for(const sql of ["UPDATE tasks SET claimed_by='other' WHERE id=$1","UPDATE tasks SET status='queued' WHERE id=$1","UPDATE task_leases SET lease_until=NOW()-interval '1 second' WHERE task_id=$1","UPDATE task_leases SET claimer='other' WHERE task_id=$1","UPDATE task_leases SET claimed_at=claimed_at-interval '1 second' WHERE task_id=$1","UPDATE task_leases SET released_at=NOW() WHERE task_id=$1"]){
  await fixture.pool.query(sql,[fixture.task]);await deny();
  await fixture.pool.query("UPDATE tasks SET claimed_by=$2,status='in_progress' WHERE id=$1",[fixture.task,input.actor]);
  await fixture.pool.query("UPDATE task_leases l SET claimer=t.claimed_by,claimed_at=t.claimed_at,lease_until=NOW()+interval '1 hour',released_at=NULL FROM tasks t WHERE l.task_id=t.id AND t.id=$1",[fixture.task]);
 }
 await fixture.pool.query("UPDATE workflows SET source_repo='other/repo' WHERE id=$1",[id]);await deny();
 await fixture.pool.query('UPDATE workflows SET source_repo=$2 WHERE id=$1',[id,current.source_repo]);
 await fixture.pool.query("UPDATE workflows SET current_definition_version_id=NULL WHERE id=$1",[id]);await deny();
 await fixture.pool.query('UPDATE workflows SET current_definition_version_id=$2 WHERE id=$1',[id,current.id]);
 // 身份不合法不能通过暂停逃逸；发布漂移则不应阻止安全停用。
 await fixture.pool.query("UPDATE workflows SET status='retired' WHERE id=$1",[id]);
 expect((await fixture.request(route,{...input,status:'paused'})).status).toBeGreaterThanOrEqual(400);
 await fixture.pool.query("UPDATE workflows SET status='paused' WHERE id=$1",[id]);
 const badPayload=structuredClone(current.payload);delete badPayload.contract.runtime;
 const badDefinition=(await fixture.pool.query(`INSERT INTO workflow_definition_versions(workflow_id,payload,contract_sha256,payload_sha256,source_repo,source_path,source_commit)
  SELECT workflow_id,$2,contract_sha256,$3,source_repo,source_path,source_commit FROM workflow_definition_versions WHERE id=$1 RETURNING id`,[current.id,badPayload,'d'.repeat(64)])).rows[0];
 await fixture.pool.query('UPDATE workflows SET current_definition_version_id=$2 WHERE id=$1',[id,badDefinition.id]);
 await deny();await deny({...input,status:'paused'});
 await fixture.pool.query('UPDATE workflows SET current_definition_version_id=$2 WHERE id=$1',[id,current.id]);
 const {randomUUID}=await import('node:crypto');
 async function clonedRelease(patch){
  const row=(await fixture.pool.query(`INSERT INTO release_versions(release_key,manifest_sha256,request_sha256,environment,target,actor,payload)
   SELECT $2,manifest_sha256,request_sha256,$3,$4,actor,$5 FROM release_versions WHERE id=$1 RETURNING *`,[release.id,randomUUID(),patch.environment??release.environment,patch.target??release.target,patch.payload??release.payload])).rows[0];
  const observed=await fixture.request(`/releases/${row.id}/observations`,{event_key:randomUUID(),attempt_key:randomUUID(),environment:row.environment,target:row.target,components:row.payload.components,collector:'fixture-collector',observed_at:new Date().toISOString(),evidence_ref:'fixture:bounded-negative-release'});
  expect(observed.status).toBe(201);
  return {...input,release_id:row.id,observation_id:observed.body.observation.id};
 }
 for(const patch of [{environment:'scratch'},{target:'fixture-host/other'},{target:'fixture-host'}])await deny(await clonedRelease(patch));
 for(const mutate of [
  p=>{p.components=p.components.filter(c=>c.kind!=='repo');},
  p=>{p.components=p.components.filter(c=>c.path!=='profile.json');},
  p=>{p.components=p.components.filter(c=>c.path!=='work.mjs');},
  p=>{p.components.push({...p.components.find(c=>c.path==='work.mjs'),path:'unbound.mjs'});},
 ]){const payload=structuredClone(release.payload);mutate(payload);await deny(await clonedRelease({payload}));}
 // 真实release gate从新观测组件计算gaps/actual_matches；不改不可变旧证据。
 const drift=await fixture.request(`/releases/${release.id}/observations`,{event_key:randomUUID(),attempt_key:randomUUID(),environment:release.environment,target:release.target,components:release.payload.components.filter(c=>c.kind==='repo'),collector:'fixture-collector',observed_at:new Date().toISOString(),evidence_ref:'fixture:actual-drift'});
 expect(drift.status).toBe(201);await deny();
 expect((await fixture.request(`/releases/${release.id}/gate`)).body).toMatchObject({deployed:false,actual_matches:false});
 expect((await fixture.request(route,{status:'paused',actor:input.actor,task_id:fixture.task,reason:'故障暂停'})).status).toBe(200);
},30000);


it('Foundation激活写事件或读回失败必须回滚状态及事件',async()=>{
 const {id,input,route}=await activationFixture();
 await fixture.pool.query(`CREATE FUNCTION deny_activation_event() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture-event-write-failed'; END $$ LANGUAGE plpgsql;
  CREATE TRIGGER deny_activation_event BEFORE INSERT ON task_events FOR EACH ROW EXECUTE FUNCTION deny_activation_event()`);
 expect((await fixture.request(route,input)).status).toBe(500);
 expect((await fixture.pool.query('SELECT status FROM workflows WHERE id=$1',[id])).rows[0].status).toBe('paused');
 await fixture.pool.query('DROP TRIGGER deny_activation_event ON task_events');
 await fixture.pool.query(`CREATE FUNCTION deny_activation_readback() RETURNS trigger AS $$ BEGIN NEW.status='paused'; RETURN NEW; END $$ LANGUAGE plpgsql;
  CREATE TRIGGER deny_activation_readback BEFORE UPDATE ON workflows FOR EACH ROW EXECUTE FUNCTION deny_activation_readback()`);
 expect((await fixture.request(route,input)).body.error).toBe('foundation_runtime_status_readback_failed');
 expect((await fixture.pool.query("SELECT * FROM task_events WHERE event_type='foundation_runtime_status_changed'")).rows).toHaveLength(0);
 expect((await fixture.pool.query('SELECT status FROM workflows WHERE id=$1',[id])).rows[0].status).toBe('paused');
},30000);
