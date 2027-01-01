import {pushQiumiStatus} from '../../notion-gtd-sync.js';
import {startRun,finishRun} from '../../lib/task-run.js';
import {claimFoundationTask} from '../../workflow-foundation/claim.js';
import {expect,it,vi} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {appServerFixture} from '../../../scripts/commander-workflow/__tests__/app-server-fixture.mjs';
import * as transport from '../../recurring-notion-sync.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';
import {buildTaskRunNotionBodyBlock,ingestDelegatedPage} from '../../notion-push-sync.js';
import {foundationHttpFixture} from './workflow-foundation-http.js';
import {FOUNDATION_FIXTURE_REPO} from './workflow-foundation-db.js';

// 只替换模型和外部 Notion 服务。真实 Worker 进程从本机 Brain HTTP 领取，启动 DBOS 和 stdio 子进程。
function installAppServer(fixture,status,expectedMode='api-only') {
  const subscription=path.join(fs.realpathSync(fixture.root),'subscription-fixture');
  fs.mkdirSync(subscription,{mode:0o700});
  fs.writeFileSync(path.join(subscription,'auth.json'),JSON.stringify({
    auth_mode:'chatgpt',tokens:{access_token:'fixture-only'},
  }),{mode:0o600});
  const home=path.join(fs.realpathSync(fixture.root),'codex-fixture');
  fs.mkdirSync(home,{mode:0o700});
  fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({
    auth_mode:'apikey',OPENAI_API_KEY:'fixture-credential',
  }),{mode:0o600});
  const command=path.join(home,'codex.cjs');
  const server=appServerFixture(`
    const {task_id,run_id,input}=JSON.parse(fs.readFileSync('../frozen/workflow-run-input.json'));
    const selected=process.env.CODEX_HOME===${JSON.stringify(subscription)}?'subscription':
      process.env.CODEX_HOME===${JSON.stringify(home)}?'api-only':null;
    assert(selected);
    ${expectedMode===null?'':`assert.equal(selected,${JSON.stringify(expectedMode)});`}
    fs.writeFileSync(require('node:path').join(${JSON.stringify(fixture.root)},task_id+'.mode'),selected,{flag:'wx'});
    assert(goal.objective.includes('run-review.json'));
    const child=require('node:crypto').randomUUID();
    const status=${JSON.stringify(status)};
    const completed=status==='completed';
    const digest=require('node:crypto').createHash('sha256').update(input.challenge).digest('hex');
    notify('item/completed',{turnId,item:{id:child,type:'subAgentActivity',kind:'started',
      agentThreadId:child,agentPath:'/root/digest',model:'fixture-child'}});
    for(const id of [child,threadId])notify('thread/tokenUsage/updated',{threadId:id,turnId,
      tokenUsage:{total:{inputTokens:28,outputTokens:6,cachedInputTokens:4}}});
    notify('turn/completed',{threadId:child,turn:{id:turnId,status:'completed',
      startedAt:1760000001,completedAt:1760000003,items:[]}});
    fs.writeFileSync('run-review.json',JSON.stringify({task_id,run_id,goal_met:completed,
      issues:[{activity_id:'digest',category:'skill',recovered:completed,lesson:'重新核实输入长度'}],
      suggestion:'补充空输入回归'}));
    fs.writeFileSync('workflow-result.json',JSON.stringify({task_id,run_id,status,summary:'随机挑战执行记录',
      evidence:[{ref:'fixture:digest'}],deliveries:completed?[{activity_key:'digest',outputs:{digest}}]:[]}));
    finishTurn();
  `);
  const marker=path.join(fixture.root,'app-server-started');
  const recordStart=`require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');`;
  fs.writeFileSync(command,`#!/usr/bin/env node\n${recordStart}\n${server}`,{mode:0o700});
  const file=path.join(fixture.root,'worker.json');
  const config=JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file,JSON.stringify({...config,codex_auth:{mode:'api-only',home},codex_command:command,
    codex_auth_profiles:{subscription:{mode:'subscription',home:subscription}}}));
  return marker;
}

async function dispatch(fixture,tenantId,challenge,environment='production',choice) {
  const originDatabaseId=randomUUID(),pageId=randomUUID(),zhPageId=randomUUID();
  const marker='[workflow:'+fixture.key+']';
  const env={NOTION_GTD_DB_ID:originDatabaseId,
    NOTION_FOUNDATION_SCOPES:JSON.stringify([{environment,source_database_id:originDatabaseId,source_tenant_id:'default',
      tenant_id:tenantId,machine_id:'fixture-host',repo:FOUNDATION_FIXTURE_REPO}])};
  const page={id:pageId,parent:{type:'database_id',database_id:ENGLISH_TASKS_DB},properties:{
    Name:{title:[{plain_text:'通用运行报告验收'}]},Status:{status:{name:'Delegated'}},
    Description:{rich_text:[{plain_text:'[zh:'+zhPageId.replaceAll('-','')+'] '+marker}]},
    'Execution Mode':{select:{name:choice==='订阅'?'API':'Subscription'}},
  }};
  const receipts=[];
  const request=vi.spyOn(transport,'notionReq').mockImplementation(async(_token,url,method,body)=>{
    if(method==='GET'&&url==='/pages/'+zhPageId)return {
      id:zhPageId,parent:{type:'database_id',database_id:originDatabaseId},properties:{
        名称:{title:[{plain_text:'通用运行报告验收'}]},状态:{status:{name:'委派'}},
        备注:{rich_text:[{plain_text:marker}]},执行方式:{select:choice?{name:choice}:null},
        OpenClaw任务号:{rich_text:[{plain_text:'en:'+pageId.replaceAll('-','')}]},
      }};
    if(method==='GET'&&url.split('?')[0]==='/blocks/'+zhPageId+'/children'){
      return {results:[{type:'paragraph',paragraph:{rich_text:[{plain_text:JSON.stringify({challenge})}]}}],has_more:false};
    }
    if(method==='PATCH'&&url==='/pages/'+pageId){
      receipts.push(body.properties.Description.rich_text[0].text.content);
      return {id:pageId};
    }
    throw Error('unexpected_notion_request');
  });
  try {
    const ingest=()=>ingestDelegatedPage(fixture.pool,'fixture',page,{env});
    const {taskId,kind}=await ingest();
    expect(kind).toBe('workflow_dispatch');
    expect(receipts[0]).toContain('brain:'+taskId);
    const resolved=choice==='API'||choice==='订阅'?choice:environment==='production'?'API':'订阅';
    expect(receipts[0]).toContain(`执行方式：${choice??'自动'} → ${resolved}`);
    expect(await ingest()).toMatchObject({taskId,kind});
    expect(receipts).toHaveLength(2);
    return {taskId,pageId,zhPageId};
  } finally {request.mockRestore();}
}

async function assertMirror(pool,pageId,zhPageId,status,route,reason) {
  const patches=new Map(),blocks=new Map();
  async function notionReq(_token,url,method,body) {
    if(method==='GET'&&url==='/pages/'+zhPageId)return {properties:{状态:{status:{name:'进行中'}}}};
    for(const page of [pageId,zhPageId]){
      if(method==='PATCH'&&url==='/pages/'+page)patches.set(page,body.properties);
      if(method==='PATCH'&&url==='/blocks/'+page+'/children')
        blocks.set(page,{...body.children[0],id:'progress-'+page});
      if(method==='GET'&&url.startsWith('/blocks/'+page+'/children?'))
        return {results:blocks.has(page)?[blocks.get(page)]:[],has_more:false};
      if(method==='GET'&&url.startsWith('/blocks/progress-'+page+'/children?'))
        return {results:blocks.get(page).toggle.children,has_more:false};
    }
    return {};
  }
  const sync=()=>pushQiumiStatus(pool,'fixture',{notionReq});
  expect((await sync()).pushed).toBe(1);
  const [zh,en]={completed:['已完成','Done'],failed:['失败','Failed'],blocked:['受阻','Blocked']}[status];
  expect(patches.get(zhPageId).状态.status.name).toBe(zh);
  expect(patches.get(pageId).Status.status.name).toBe(en);
  expect(blocks.size).toBe(2);
  if(reason)for(const block of blocks.values())expect(JSON.stringify(block)).toContain(reason);
  for(const block of blocks.values())expect(JSON.stringify(block)).toContain(route);
  if(status==='completed')for(const block of blocks.values())expect(JSON.stringify(block)).toContain('100%');
  expect((await sync()).pushed).toBe(0);
}

it.each([
  ['completed','production',undefined,'api-only'],
  ['completed','staging','自动','subscription'],
  ['completed','production','订阅','subscription'],
  ['completed','staging','API','api-only'],
  ['failed','staging','API','api-only'],
  ['needs_review','production','订阅','subscription'],
])('通用运行报告闭环 %s %s %s',async (status,environment,choice,expectedMode)=>{
  const fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false});
  try {
    const {registration,release}=await fixture.publish({environment});
    installAppServer(fixture,status,expectedMode);
    const tenantId=randomUUID(),challenge=randomUUID().replaceAll('-','');
    const {taskId,pageId,zhPageId}=await dispatch(fixture,tenantId,challenge,environment,choice);
    const execution=await fixture.worker(taskId).done;
    expect(execution,JSON.stringify(execution)).toMatchObject({code:0});
    const {rows:[task]}=await fixture.pool.query('SELECT * FROM tasks WHERE id=$1',[taskId]);
    const expected=status==='needs_review'?'blocked':status;
    expect(task,JSON.stringify(task.result.foundation_reconciliation)).toMatchObject({
      status:expected,tenant_id:tenantId,payload:{requires_native_agent:true,notion_page_id:pageId,notion_zh_page_id:zhPageId},
      result:{foundation_reconciliation:{dbos_status:'SUCCESS',status:expected}},
    });
    // 模拟 App Server 只发子线程启动事件，不靠业务 Skill 额外补进度。
    expect(task.result.activity_events.filter(e=>e.action==='start')).toEqual([
      {id:'digest',action:'start',source:'native_agent'},
    ]);
    const runId=task.result.foundation_runner.run_id;
    if(status==='completed')expect(task.result.foundation_result.workflow_result.deliveries[0].outputs.digest)
      .toBe(createHash('sha256').update(challenge).digest('hex'));
    const runs=async()=> (await fixture.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[taskId])).rows;
    const rows=await runs();
    expect(rows).toHaveLength(1);
    // 用派单和领取时的标识核对落库结果，防止将别的任务或重试的报告挂到本次运行。
    expect(rows[0]).toMatchObject({task_id:taskId,run_id:runId,context:{
      execution_mode:choice==='API'||choice==='订阅'?expectedMode:'auto',resolved_auth_mode:expectedMode,
    }});
    expect(rows[0].result.agent_sessions).toMatchObject([
      {activity_id:null,model:'fixture-parent',tokens_in:28},
      {activity_id:'digest',model:'fixture-child',tokens_in:28,cached_tokens:4,tokens_out:6,
        started_at:new Date(1760000001000).toISOString(),ended_at:new Date(1760000003000).toISOString(),duration_ms:2000},
    ]);
    expect(rows[0].result.run_report).toMatchObject({
      schema_version:1,task_id:taskId,run_id:runId,activity_keys:['digest'],
      delivered_keys:status==='completed'?['digest']:[],workflow_id:registration.workflow_id,workflow_key:fixture.key,
      workflow_definition_version_id:registration.current_definition_version_id,release_id:release.id,
      status:expected,review:{task_id:taskId,run_id:runId,goal_met:status==='completed',
        issues:[{activity_id:'digest',category:'skill',recovered:status==='completed'}],suggestion:'补充空输入回归'},
    });
    const body=JSON.stringify(buildTaskRunNotionBodyBlock(rows[0]));
    const route=`执行方式：${choice??"自动"} → ${expectedMode==="subscription"?"订阅":"API"}`;
    expect(body).toContain(route);
    expect(body).not.toContain(fixture.root);
    for(const s of ['运行报告','fixture-child','补充空输入回归'])expect(body).toContain(s);
    expect(body).not.toContain(challenge);
    const replay=await fixture.request('/workflow-foundation/tasks/'+taskId+'/reconcile',
      {machine_id:'fixture-host',run_id:runId});
    expect(replay.body.status).toBe(expected);
    expect(await runs()).toEqual(rows);
    await assertMirror(fixture.pool,pageId,zhPageId,expected,route);
  } finally {await fixture.close();}
},90000);

it.each([
  ['production','订阅','订阅','API','api-only'],
  ['staging','自动','订阅','API','api-only'],
  ['staging','API','API','订阅','subscription'],
  ['production','自动','API','订阅','subscription'],
])('缺少所选身份 %s %s 时禁止启动，下一单仍可显式使用剩余配置',async(environment,choice,resolved,available,mode)=>{
  const fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false});
  try {
    await fixture.publish({environment});
    const marker=installAppServer(fixture,'completed',mode);
    const file=path.join(fixture.root,'worker.json');
    const config=JSON.parse(fs.readFileSync(file));
    if(mode==='subscription')config.codex_auth=config.codex_auth_profiles.subscription;
    delete config.codex_auth_profiles;
    fs.writeFileSync(file,JSON.stringify(config));
    const tenantId=randomUUID();
    const enqueue=option=>dispatch(fixture,tenantId,randomUUID().replaceAll('-',''),environment,option);
    const loop=fixture.workerLoop();
    const {taskId,pageId,zhPageId}=await enqueue(choice);
    expect(await loop.waitFor(taskId)).toBe('failed');
    expect(fs.existsSync(marker)).toBe(false);
    const read=async id=>(await fixture.pool.query('SELECT status,payload,result FROM tasks WHERE id=$1',[id])).rows[0];
    await assertMirror(fixture.pool,pageId,zhPageId,'failed',`执行方式：${choice} → ${resolved}`,'未配置所选身份，任务未启动，也未切换账号');
    const task=await read(taskId);
    expect(task).toMatchObject({status:'failed',payload:{resolved_auth_mode:resolved==='订阅'?'subscription':'api-only'},
      result:{foundation_reconciliation:{dbos_status:'NOT_STARTED',reason_code:'foundation_worker_auth_profile_missing'}}});
    const next=await enqueue(available);
    expect(await loop.waitFor(next.taskId)).toBe('completed');
    expect((await loop.stop()).code).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(await read(next.taskId)).toMatchObject({status:'completed',payload:{resolved_auth_mode:mode}});
    expect(await read(taskId)).toEqual(task);
  } finally {await fixture.close();}
},90000);

it('同一 Worker 配置连续接单时按本单选择，历史运行和双语回执互不串单',async()=>{
  const fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false});
  try {
    await fixture.publish({environment:'production'});
    installAppServer(fixture,'completed',null);
    const config=path.join(fixture.root,'worker.json'), initial=fs.readFileSync(config);
    const tenant=randomUUID(), orders=[], loop=fixture.workerLoop();
    for(const [choice,requested,expected,label] of [
      ['订阅','subscription','subscription','订阅'],
      ['API','api-only','api-only','API'],
      ['自动','auto','api-only','API'],
      ['订阅','subscription','subscription','订阅'],
    ]){
      const challenge=randomUUID().replaceAll('-','');
      const {taskId,pageId,zhPageId}=await dispatch(fixture,tenant,challenge,'production',choice);
      const observed=path.join(fixture.root,taskId+'.mode');
      expect(await loop.waitFor(taskId)).toBe('completed');
      expect(fs.readFileSync(observed,'utf8')).toBe(expected);
      expect(fs.readFileSync(config).equals(initial)).toBe(true);
      const route=`执行方式：${choice} → ${label}`;
      await assertMirror(fixture.pool,pageId,zhPageId,'completed',route);
      orders.push({taskId,route,requested,expected,digest:createHash('sha256').update(challenge).digest('hex')});
    }
    const exit=await loop.stop();
    expect(exit.code).toBe(0);
    const finished=exit.stdout.trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.task_id);
    expect(finished.map(row=>row.task_id)).toEqual(orders.map(order=>order.taskId));
    const runs=new Set();
    for(const order of orders){
      const {rows}=await fixture.pool.query(`SELECT r.*,t.result AS task_result FROM task_runs r
        JOIN tasks t ON t.id=r.task_id WHERE r.task_id=$1`,[order.taskId]);
      expect(rows).toHaveLength(1);
      const [run]=rows;
      runs.add(run.run_id);
      expect(run.context).toMatchObject({execution_mode:order.requested,resolved_auth_mode:order.expected});
      expect(run.task_result.foundation_result.workflow_result.deliveries[0].outputs.digest).toBe(order.digest);
      const report=JSON.stringify(buildTaskRunNotionBodyBlock(run));
      expect(report).toContain(order.route);
      expect(report).not.toContain(fixture.root);
    }
    expect(runs.size).toBe(4);
  } finally {await fixture.close();}
},120000);

// 历史样本仅合成报告，运行号、冻结版本与租户归属都取自真正的登记和绑定。
it('通用运行报告按租户与版本读取 100 份，锁定窗口且跨租户不可见',async()=>{
  const fixture=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false});
  try {
    const {registration}=await fixture.publish({environment:'production'});
    const {pool}=fixture;
    const scope={tenantId:randomUUID(),workflowId:registration.workflow_id,machineId:'fixture-host'};
    const other=randomUUID();
    const claim=async tenantId=>{
      const {taskId}=await dispatch(fixture,tenantId,randomUUID().replaceAll('-',''));
      return (await claimFoundationTask(pool,{auth_routing:true,machine_id:'fixture-host',task_id:taskId})).job;
    };
    const primary=await claim(scope.tenantId);
    const history=async (job,success,repeat=false,legacy=false)=>{
      const runId=repeat?randomUUID():job.run_id;
      if(repeat)await startRun({taskId:job.task_id,runId,source:'commander-foundation',
        context:{workflow_key:fixture.key},definition:{...job.definition,attempt_key:runId}},{pool});
      const result=legacy ? {foundation_result:{receipts:[{activity_key:'cleanup',outputs:{}}]}} : {
        run_report:{schema_version:1,status:success?'completed':'failed',workflow_id:scope.workflowId,
          workflow_key:fixture.key,workflow_definition_version_id:registration.current_definition_version_id,
          review:{task_id:job.task_id,run_id:runId,goal_met:success,suggestion:'不得回传历史原文',
            issues:success?[{activity_id:'digest',category:'skill',recovered:true,lesson:'已解决'}]:[]}},
        agent_sessions:[{activity_id:'digest',model:'fixture-child',status:'completed',attempt:1,
          tokens_in:8,tokens_out:3,cached_tokens:2,duration_ms:2000,outcome:success?'delivered':'fail'}],
      };
      expect(await finishRun({runId,status:success?'success':'failed',result},
        {pool,strict:true,emit:async()=>{}})).toEqual({updated:true});
      return runId;
    };
    const initialRun=await history(primary,false);
    const next=await claim(scope.tenantId);
    expect(next.input.__run_insights).toMatchObject({sample_size:1,versions:[{
      workflow_definition_version_id:registration.current_definition_version_id,
      followup:{trace:1,goal_unmet:1,missing_review:0},
    }]});
    expect(JSON.stringify(next.input.__run_insights)).not.toContain(initialRun);
    expect(JSON.stringify(next.input.__run_insights.versions)).not.toContain('不得回传历史原文');
    let throughRunId;
    for(let n=0;n<100;n++)throughRunId=await history(primary,n>=10,true);
    const foreign=await history(await claim(other),false,false,true);
    await history(primary,true,true);
    const {loadRunInsights}=await import('../../workflow-foundation/run-insights.js');
    const insight=await loadRunInsights(pool,{...scope,throughRunId});
    expect(insight).toMatchObject({sample_size:100,completed:90,failed:10,success_rate:0.9,
      coverage:{report_runs:100,review_runs:100,session_runs:100},
      versions:[{workflow_definition_version_id:registration.current_definition_version_id,sample_size:100}],
      activities:[{activity_id:'digest',attempts:100,delivered:90}],
    });
    expect(JSON.stringify(insight)).not.toContain('不得回传历史原文');
    expect(insight.next_before).toBeTruthy();
    expect(await loadRunInsights(pool,{...scope,before:insight.next_before})).toMatchObject({sample_size:1,failed:1});
    expect(await loadRunInsights(pool,{...scope,machineId:'other-host',throughRunId})).toMatchObject({sample_size:0});
    expect(await loadRunInsights(pool,{...scope,throughRunId:foreign})).toMatchObject({sample_size:0});
    expect(await loadRunInsights(pool,{...scope,tenantId:other,throughRunId})).toMatchObject({sample_size:0});
    expect(await loadRunInsights(pool,{...scope,tenantId:other})).toMatchObject({sample_size:1,failed:1,
      versions:[{followup:{cleanup:1,missing_review:1,trace:0}}]});

    // 下一张普通业务单领取时，冻结统计与业务参数分开，不共享前一租户的原文。
    installAppServer(fixture,'completed');
    const {taskId}=await dispatch(fixture,scope.tenantId,randomUUID().replaceAll('-',''));
    const execution=await fixture.worker(taskId).done;
    expect(execution,JSON.stringify(execution)).toMatchObject({code:0});
    const {rows:[task]}=await pool.query('SELECT status,result FROM tasks WHERE id=$1',[taskId]);
    expect(task.status,JSON.stringify(task.result.foundation_reconciliation)).toBe('completed');
    const file=path.join(fixture.stateRoot,task.result.foundation_runner.run_id,'workflow-agent/frozen/workflow-run-input.json');
    const frozen=JSON.parse(fs.readFileSync(file));
    expect(frozen.input).not.toHaveProperty('__run_insights');
    expect(frozen.run_insights).toMatchObject({sample_size:100,completed:91,failed:9});
    expect(frozen.run_insights.issues).toContainEqual({activity_id:'digest',category:'skill',count:91,recovered:91});
    expect(frozen.run_insights.recommendations).not.toContain('review_skill');
    expect(frozen.run_insights).not.toHaveProperty('through_run_id');
    expect(frozen.run_insights).not.toHaveProperty('next_before');
    expect(JSON.stringify(frozen.run_insights)).not.toContain('不得回传历史原文');
  } finally {await fixture.close();}
},90000);
