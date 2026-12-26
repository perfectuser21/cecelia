import {createHash, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {privateFixtureDatabase} from '../fixtures/private-fixture-db.js';
import {directory} from '../../execution-directory/directory.js';
import {dispatchNextTask} from '../../dispatcher.js';
import {drainTick, cancelDrain} from '../../drain.js';
import {FAILURE_THRESHOLD, getState, recordFailure, reset} from '../../circuit-breaker.js';

const harness = vi.hoisted(() => ({pool:null,primaryOnline:true,xianOnline:false}));
vi.mock('../../db.js', () => ({ default: {
  query:(...args) => harness.pool.query(...args), connect:(...args) => harness.pool.connect(...args),
}}));
vi.mock('../../fleet-resource-cache.js', async actual => ({...await actual(),
  getRemoteCapacity:id=>({online:id==='us-mac-m4'?harness.primaryOnline:harness.xianOnline,effectiveSlots:1}),
}));
vi.mock('../../platform-utils.js', async actual => ({...await actual(),listProcessesWithElapsed:()=>[]}));
vi.mock('../../pre-flight-check.js', async actual => ({...await actual(),preFlightCheck:async () => ({passed:true})}));
vi.mock('../../alerting.js', async actual => ({...await actual(),raise:async () => {}}));
vi.mock('../../incident-reporter.js',async actual=>({...await actual(),reportIncident:async () => {}}));
vi.mock('../../event-bus.js', () => ({emit:vi.fn(),on:vi.fn()}));
vi.mock('../../lib/resource-health-gate.js', () => ({resourceHealthGate:async () => ({blocked:false})}));
vi.mock('../../lib/managed-coding-pause.js', async actual => ({...await actual(),recoverPausedManagedCodingTask:async () => null}));
vi.mock('../../runtime-safety.js', async actual => ({...await actual(),assertExternalExecutionAllowed:() => {}}));
vi.mock('../../github-credentials.js', () => ({resolveGitHubToken:async () => 'local-fixture-only'}));
vi.mock('../../dispatch-stats.js', async actual => ({...await actual(),recordDispatchResult:vi.fn()}));
vi.mock('../../executor.js', async actual => ({...await actual(), getBillingPause:() => ({active:false}),
  checkServerResources:()=>({effectiveSlots:8,metrics:{max_pressure:0}})}));

const require=createRequire(import.meta.url);
const {createFleetWorkerServer}=require('../../../scripts/fleet-worker/fleet-worker.cjs');
const runnerModule=require('../../../scripts/fleet-worker/coding-runner.cjs');
const repo='perfectuser21/zenithjoy-skills', ws='perfectuser21/zenithjoy-workspace';
const version=randomUUID(), machine='ed3555dc-4777-446c-bdf0-d928d6a08ef1';
const base='b'.repeat(40), branch='cp-fleet-bridge';
let fixture, root, server, hits, endpoint;
const key='local-fixture-token-' + randomUUID();

beforeEach(async () => {
  harness.primaryOnline=true;
  harness.xianOnline=false;
  vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED','true');
  const realFetch=globalThis.fetch;
  root=fs.mkdtempSync(path.join(process.getuid()===0?os.homedir():os.tmpdir(),'fleet-dispatch-'));
  const launcher=path.join(root,'model'), script='#!/bin/sh\ncp "$1" ./model-input.json\n';
  fs.writeFileSync(launcher,script,{mode:0o700});
  const worker=runnerModule.createCodingRunner({stateRoot:path.join(root,'runs'),launcher,
    launcherSha256:createHash('sha256').update(script).digest('hex')});
  const authority='/usr/local/etc/cecelia/poteto-runner.json', local=path.join(root,'runner.json');
  fs.writeFileSync(local, JSON.stringify({repositories:{[repo]:path.join(root,'checkout')},
    registered_products:{[repo]:{base_branch:'main',github_credential:'worker'}}}),{mode:0o600});
  // 仅映射 Worker 的系统配置读取；CI 无生产主机的 root 配置或单仓凭据。
  const protectedParent=runnerModule.requireProtectedParents;
  vi.spyOn(runnerModule,'requireProtectedParents').mockImplementation((file,...args)=>
    file===authority?undefined:protectedParent(file,...args));
  const open=fs.openSync.bind(fs), stat=fs.fstatSync.bind(fs), localStat=fs.statSync(local);
  vi.spyOn(fs,'openSync').mockImplementation((file,...args)=>open(file===authority?local:file,...args));
  vi.spyOn(fs,'fstatSync').mockImplementation((fd,...args)=>{
    const value=stat(fd,...args);
    if(value.dev===localStat.dev && value.ino===localStat.ino)value.uid=0;
    return value;
  });
  hits=[];
  server=createFleetWorkerServer({machineId:'us-mac-m4',attemptToken:key,codingRunner:worker});
  server.on('request',request => hits.push(request.url));
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  endpoint='http://127.0.0.1:'+server.address().port;
  vi.stubEnv('HOME',root);
  vi.stubEnv('GH_TOKEN','');
  vi.stubEnv('GITHUB_TOKEN','');
  vi.stubEnv('KERNEL_FLEET_BRIDGE_TOKEN',key);
  vi.stubGlobal('fetch',(url,options)=>{
    if (String(url).startsWith(endpoint+'/')) return realFetch(url,options);
    if (String(url)==='https://api.github.com/repos/'+ws+'/git/ref/heads/main') {
      return Promise.resolve(Response.json({ref:'refs/heads/main',object:{type:'commit',sha:base}}));
    }
    throw Error('fixture_network_unexpected: '+new URL(url).pathname);
  });
  fixture=await privateFixtureDatabase('fleetdispatch',async db=>{
    // 复制已经迁移的正式列；所有数据和写入均留在本例的独立 schema。
    for (const table of ['tasks','work_routing_receipts','task_dependencies','task_leases','harness_gap_dependencies','initiative_runs',
      'map_scope_repositories','execution_nodes','execution_node_versions','system_registry','execution_grants','task_runs',
      'callback_queue','capacity_reservations','kernel_controller_sessions','headed_task_takeovers',
      'working_memory','circuit_breaker_states','decision_log','task_events','device_locks','cecelia_events','workflows','harness_attempts']) {
      await db.query('CREATE TABLE '+table+' AS TABLE public.'+table+' WITH NO DATA');
    }
    await db.query('CREATE UNIQUE INDEX ON working_memory(key); CREATE UNIQUE INDEX ON circuit_breaker_states(key); CREATE UNIQUE INDEX ON task_runs(run_id)');
    await db.query("INSERT INTO system_registry(id,type,name,status,metadata) VALUES ($1,'machine','M4','active','{}')",[machine]);
    await db.query("INSERT INTO execution_nodes(machine_registry_id,canonical_id,current_version_id) VALUES ($1,'us-mac-m4',$2)",[machine,version]);
    await db.query("INSERT INTO execution_node_versions(id,machine_registry_id,state,platform,endpoints) VALUES ($1,$2,'active','darwin',$3)",[version,machine,{worker:endpoint}]);
  });
  harness.pool=fixture.createPool(6);
  reset('cecelia-run');
  for(let i=0;i<FAILURE_THRESHOLD;i++) await recordFailure('cecelia-run');
  expect(getState('cecelia-run').state).toBe('OPEN');
});

afterEach(async()=>{
  server?.closeAllConnections();
  if(server) await new Promise(ok=>server.close(ok));
  reset('cecelia-run');
  await fixture?.close();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  fs.rmSync(root,{force:true,recursive:true});
});

async function enqueue(physical,{forge=false,revoke=false,wide=false}={}) {
  const slug=physical.split('/')[1], id=randomUUID(), route=randomUUID(), project=randomUUID();
  const registered=physical===repo;
  const scope=[registered?'skill_distribution':'customer_first_success'];
  const evidence={branch,base_sha:base,...(registered?{registered_coding:true,base_repo:physical,base_ref:'refs/heads/main'}:{})};
  const payload={...evidence,base_repo:physical,repo:slug,work_kind:'coding_mutation',change_kind:'bugfix',routing_receipt_id:route,
    map_scope:scope,orchestrator:'codex-bridge'};
  const p=harness.pool;
  await p.query('INSERT INTO map_scope_repositories(repo,adapter_config) VALUES ($1,$2)',[slug,{source_repo:physical}]);
  const profile=registered?'managed-coding-registered':'managed-coding-workspace';
  await p.query(`INSERT INTO execution_grants(id,node_version_id,surface,provider,account_id,repo_scope,profile_id,state)
      VALUES ($1,$2,'harness','codex','team6',$3,$4,$5)`,[randomUUID(),version,wide?[physical,'perfectuser21/unrelated']:[physical],profile,revoke?'revoked':'active']);
  await p.query(`INSERT INTO tasks(id,title,description,prd_content,task_type,status,priority,payload,project_id,metadata,execution_attempts,created_at,queued_at,updated_at)
    VALUES($1,$2,'修复已登记的编程路径','按原任务验证运行回执','codex_dev','queued','P1',$3,$4,'{}',0,now(),now(),now())`,[id,'独立回归 '+id,payload,project]);
  await p.query(`INSERT INTO work_routing_receipts(id,task_id,anchor_generation,created_at,router_version,work_kind,change_kind,
    repo,map_scope,impact_contract_required,canonical_task_type,pipeline,orchestrator,map_scope_validation_version,evidence)
    VALUES($1,$2,1,now(),'work-router-v1','coding_mutation','bugfix',$3,$4,false,'codex_dev','agent_development','codex-bridge',
    'active-business-node-v1',$5)`,[route,id,slug,JSON.stringify(scope),{...evidence,branch:forge?'cp-unrelated':branch}]);
  await directory.refresh({pool:p});
  return id;
}

it.each([[repo,true],[repo,false],[ws,false]])('旧桥 OPEN 时，%s 在一个 tick 被正式主 Worker 接受（西安在线 %s）',async (physical,online)=>{
  harness.xianOnline=online;
  const id=await enqueue(physical);
  const result=await dispatchNextTask(null);
  expect(result,JSON.stringify(result)).toMatchObject({dispatched:true,task_id:id});
  expect(hits).toContain('/coding/runs/start');
  const row=(await harness.pool.query('SELECT status,claimed_by,payload FROM tasks WHERE id=$1',[id])).rows[0];
  expect(row).toMatchObject({status:'in_progress',payload:{current_run_id:result.run_id}});
  expect(row.claimed_by).toBeTruthy();
  const {rows:runs}=await harness.pool.query('SELECT task_id,run_id,status,context FROM task_runs WHERE task_id=$1',[id]);
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({run_id:result.run_id,status:'running',
    context:{coding_launch:{status:'accepted',schema_version:'fleet-coding-start/v1',repo:physical}}});
  const workerInput=path.join(root,'runs',id,result.run_id,'model-input.json');
  await vi.waitFor(()=>expect(fs.existsSync(workerInput)).toBe(true));
  expect(JSON.parse(fs.readFileSync(workerInput))).toMatchObject({task_id:id,run_id:result.run_id,repo:physical,account_id:'team6'});
  expect(getState('cecelia-run').state).toBe('OPEN');
});

async function expectNoWorkerRun(id) {
  expect(hits).toEqual([]);
  const {rows:[row]}=await harness.pool.query('SELECT claimed_by,claimed_at,status,payload FROM tasks WHERE id=$1',[id]);
  expect(row).toMatchObject({claimed_by:null,claimed_at:null,status:'queued'});
  expect(row.payload.current_run_id).toBeUndefined();
  expect((await harness.pool.query('SELECT run_id FROM task_runs WHERE task_id=$1',[id])).rowCount).toBe(0);
  expect(fs.existsSync(path.join(root,'runs',id))).toBe(false);
}

it.each([
  [repo,{forge:true}],[repo,{revoke:true}],[ws,{revoke:true}],[ws,{wide:true}],
])('%s 使用错误分支、已撤销授权或越界授权时无法启动 Worker',async (physical,alteration)=>{
  const id=await enqueue(physical,alteration);
  await dispatchNextTask(null);
  await expectNoWorkerRun(id);
});

it('登记仓 P0 任务在编程配额满时留在队列，归还本轮认领',async ()=>{
  const id=await enqueue(repo);
  await harness.pool.query("UPDATE tasks SET priority='P0' WHERE id=$1",[id]);
  await harness.pool.query(`INSERT INTO tasks(id,status,task_type,executor_kind,payload)
    VALUES($1,'in_progress','codex_dev','external-worker','{}')`,[randomUUID()]);
  expect(await dispatchNextTask(null)).toMatchObject({dispatched:false,reason:'codex_pool_full',task_id:id});
  await expectNoWorkerRun(id);
});

it('西安在线但主 Worker 不可用时不派发也不回退',async ()=>{
  const id=await enqueue(repo);
  await harness.pool.query("UPDATE tasks SET priority='P0' WHERE id=$1",[id]);
  harness.primaryOnline=false;
  harness.xianOnline=true;
  expect(await dispatchNextTask(null)).toMatchObject({dispatched:false,reason:'codex_pool_full',task_id:id});
  await expectNoWorkerRun(id);
});

it('全局 drain 阻止已获得单仓开发授权的 Workspace 候选进入 Fleet',async ()=>{
  const id=await enqueue(ws);
  const drained=await drainTick();
  try {
    expect(drained.success).toBe(true);
    expect(await dispatchNextTask(null)).toMatchObject({dispatched:false,reason:'draining'});
    await expectNoWorkerRun(id);
  } finally {
    const restored=await cancelDrain(drained.drain_id);
    expect(restored.success).toBe(true);
  }
});

it.each(['unchanged', 'new_owner', 'new_claim', 'lease_expired', 'cancelled'])(
  'needs_rebase 保留原候选和运行，派发期间状态为 %s', async change => {
  const id = await enqueue(repo);
  const db = harness.pool;
  const run = randomUUID(), actor = 'original-worker';
  const result = {
    coding_pathway_selection: { actor, playbook: 'bug-fix' },
    ship_candidate: { task_id: id, actor, run_id: run, branch, head_sha: 'd'.repeat(40), base_sha: base },
  };
  await db.query(`UPDATE tasks SET result=$2, payload=payload || $3::jsonb WHERE id=$1`,
    [id, result, {current_run_id: run}]);
  const executor = await import('../../executor.js');
  let beforeFailure;
  const launch = vi.spyOn(executor, 'triggerCeceliaRun').mockImplementationOnce(async () => {
    if (change === 'new_owner') await db.query("UPDATE tasks SET claimed_by=$2 WHERE id=$1", [id, actor]);
    if (change === 'new_claim') await db.query("UPDATE tasks SET claimed_at=clock_timestamp() WHERE id=$1", [id]);
    if (change === 'cancelled') await db.query("UPDATE tasks SET status='cancelled' WHERE id=$1", [id]);
    if (change === 'lease_expired') await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id, claimed_by, claimed_at, now()-interval '1 minute' FROM tasks WHERE id=$1`, [id]);
    beforeFailure = (await db.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
    return {success:false, error:'needs_rebase', detail:{branch, old_base_sha:base, new_base_sha:'e'.repeat(40)}};
  });

  const outcome = await dispatchNextTask(null);
  expect(launch).toHaveBeenCalledTimes(1);
  const {rows:[task]} = await db.query('SELECT * FROM tasks WHERE id=$1', [id]);
  expect(task).toMatchObject({result,payload:{current_run_id:run,branch,base_sha:base}});
  if (change !== 'unchanged') {
    expect(task).toEqual(beforeFailure);
  } else {
    expect(task).toMatchObject({status:'blocked',blocked_reason:'needs_rebase',claimed_by:null,claimed_at:null,
      blocked_detail:{branch,old_base_sha:base,new_base_sha:'e'.repeat(40),actor,run_id:run}});
    expect(task.blocked_detail.message).toContain('P-Stack');
  }
  expect(outcome).toMatchObject({dispatched:false,reason:'needs_rebase',task_id:id,parked:change === 'unchanged'});
  await dispatchNextTask(null);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(hits).toEqual([]);
});

async function directed(path, id) {
  const {default:express}=await import('express');
  const {default:request}=await import('supertest');
  const app=express();
  app.use(express.json());
  app.use((await import('../../routes/execution.js')).default);
  app.use((await import('../../routes/tasks.js')).default);
  return request(app).post(path==='now'?'/dispatch-now':'/tasks/'+id+'/dispatch').send({task_id:id});
}

for (const route of ['now','task']) {
  it.each(['容量耗尽','项目冲突','已有认领','原运行','有头会话','失去授权'])('定向 '+route+' 拒绝%s并保持原记录', async reason=>{
    const id=await enqueue(repo,{revoke:reason==='失去授权'});
    const db=harness.pool;
    if(reason==='容量耗尽') await db.query("INSERT INTO tasks(id,status,task_type,executor_kind,payload) VALUES($1,'in_progress','codex_dev','external-worker','{}')",[randomUUID()]);
    if(reason==='项目冲突') await db.query("INSERT INTO tasks(id,status,task_type,project_id) SELECT $2,'in_progress','dev',project_id FROM tasks WHERE id=$1",[id,randomUUID()]);
    if(reason==='已有认领') await db.query("UPDATE tasks SET claimed_by='other',claimed_at=now() WHERE id=$1",[id]);
    if(reason==='原运行') await db.query("UPDATE tasks SET status='in_progress',claimed_by='other',claimed_at=now(),payload=payload||'{\"current_run_id\":\"original\"}' WHERE id=$1",[id]);
    if(reason==='有头会话') await db.query("UPDATE tasks SET task_type='dev',created_at='2026-07-01',executor_kind='headed-session',claimed_by='other',claimed_at=now() WHERE id=$1",[id]);
    const read=async()=> (await db.query('SELECT *,xmin::text AS version FROM tasks WHERE id=$1',[id])).rows;
    const before=await read();
    const response=await directed(route,id);
    expect(response.status,JSON.stringify(response.body)).toBe(409);
    expect(await read()).toEqual(before);
    expect(hits).toEqual([]);
    expect((await db.query('SELECT * FROM task_runs')).rows).toEqual([]);
  });
}

it.each(['now','task'])('定向 %s 通过正式路由认领并启动本地 Worker',async route=>{
  const id=await enqueue(repo);
  if(route==='task') await harness.pool.query('UPDATE tasks SET project_id=NULL WHERE id=$1',[id]);
  const response=await directed(route,id);
  expect(response.status,JSON.stringify(response.body)).toBe(route==='now'?200:202);
  const run=route==='now'?response.body.runId:response.body.run_id;
  expect(run).toBeTruthy();
  const {rows}=await harness.pool.query(`SELECT t.status,t.claimed_by,t.claimed_at,r.context->'coding_launch' AS launch
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND r.run_id=$2`,[id,run]);
  expect(rows).toEqual([{status:'in_progress',claimed_by:expect.stringMatching(/.+/),claimed_at:expect.any(Date),
    launch:expect.objectContaining({status:'accepted',repo,run_id:run})}]);
  await vi.waitFor(()=>expect(fs.existsSync(path.join(root,'runs',id,run,'model-input.json'))).toBe(true));
});

it.each(['同一任务','最后一席','自动与定向'])('%s争用时仅一次启动',async kind=>{
  const id=await enqueue(repo);
  const other=kind==='同一任务'?id:await enqueue(ws);
  const [a,b]=await Promise.all([directed('now',id),kind==='自动与定向'?dispatchNextTask(null):directed('task',other)]);
  const accepted=Number(a.status===200)+Number(kind==='自动与定向'?b.dispatched:b.status===202);
  expect(accepted).toBe(1);
  if(a.status!==200) expect(a.status).toBe(409);
  if(kind!=='自动与定向' && b.status!==202) expect(b.status).toBe(409);
  expect(hits.filter(url=>url==='/coding/runs/start')).toHaveLength(1);
  const {rows}=await harness.pool.query("SELECT id,status,claimed_by,payload FROM tasks WHERE status='in_progress' OR claimed_by IS NOT NULL");
  expect(rows).toHaveLength(1);
  expect(rows[0].claimed_by).toBeTruthy();
  const run=rows[0].payload.current_run_id;
  expect((await harness.pool.query('SELECT run_id FROM task_runs')).rows).toEqual([{run_id:run}]);
  await vi.waitFor(()=>expect(fs.existsSync(path.join(root,'runs',rows[0].id,run,'model-input.json'))).toBe(true));
});

it.each([false,true])('定向启动被明确拒绝，仅归还本次认领，期间换主 %s',async changed=>{
  const id=await enqueue(repo);
  const db=harness.pool;
  const original=globalThis.fetch;
  let attempted=false;
  vi.stubGlobal('fetch',async(url,options)=>{
    if(String(url)!==endpoint+'/coding/runs/start') return original(url,options);
    attempted=true;
    if(changed) await db.query("UPDATE tasks SET claimed_by='successor',claimed_at=clock_timestamp(),payload=payload||'{\"current_run_id\":\"successor-run\"}' WHERE id=$1",[id]);
    return Response.json({error:'coding_runner_unavailable'},{status:503});
  });
  const response=await directed('task',id);
  expect(attempted).toBe(true);
  expect(response.status).toBeGreaterThanOrEqual(400);
  const {rows:[task]}=await db.query('SELECT status,claimed_by,claimed_at,payload FROM tasks WHERE id=$1',[id]);
  if(changed) expect(task).toMatchObject({status:'in_progress',claimed_by:'successor',payload:{current_run_id:'successor-run'}});
  else {
    expect(task).toMatchObject({status:'queued',claimed_by:null,claimed_at:null});
    expect(task.payload.current_run_id).toBeUndefined();
  }
});

it.each(['未释放租约','活动运行','过期路由','禁用执行器'])('无项目定向遇到%s时不改任务和运行记录',async reason=>{
  const id=await enqueue(repo);
  const db=harness.pool;
  await db.query('UPDATE tasks SET project_id=NULL WHERE id=$1',[id]);
  if(reason==='未释放租约') await db.query("INSERT INTO task_leases(task_id,lease_until) VALUES($1,now()+interval '1 hour')",[id]);
  if(reason==='活动运行') await db.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,'original','running')",[id]);
  if(reason==='过期路由') await db.query("UPDATE work_routing_receipts SET evidence='{}' WHERE task_id=$1",[id]);
  if(reason==='禁用执行器') await db.query(`UPDATE tasks SET payload=payload||'{"executor":"claude"}' WHERE id=$1`,[id]);
  const read=async()=> (await db.query('SELECT to_jsonb(t) AS task,t.xmin::text AS version,to_jsonb(r) AS run FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id')).rows;
  const before=await read();
  expect((await directed('now',id)).status).toBe(409);
  expect(await read()).toEqual(before);
  expect(hits).toEqual([]);
});

it('定向 Worker 启动回执与查询均丢失时保留认领，重复请求不再提交',async()=>{
  const id=await enqueue(repo);
  const calls=[];
  vi.stubGlobal('fetch',async url=>{
    calls.push(new URL(url).pathname);
    throw Error('响应丢失');
  });
  const response=await directed('task',id);
  const {rows:[task]}=await harness.pool.query('SELECT status,claimed_by,payload FROM tasks WHERE id=$1',[id]);
  expect(task.status).toBe('in_progress');
  expect(task.claimed_by).toBeTruthy();
  expect(task.payload.current_run_id).toBeTruthy();
  expect(response.status).toBe(202);
  expect(response.body).toMatchObject({execution_state:'unknown',run_id:task.payload.current_run_id});
  expect((await directed('now',id)).status).toBe(409);
  expect(calls).toEqual(['/coding/runs/start','/coding/runs/inspect']);
});

it.each(['task_runs','initiative_runs'])('定向拒绝已有 %s 历史的任务，保留原归属',async table=>{
  const id=await enqueue(repo);
  const db=harness.pool;
  if(table==='task_runs') await db.query("INSERT INTO task_runs(task_id,run_id,status,ended_at) VALUES($1,'previous','failed',now())",[id]);
  else await db.query("INSERT INTO initiative_runs(current_task_id) VALUES($1)",[id]);
  const version=async()=> (await db.query('SELECT xmin::text FROM tasks WHERE id=$1',[id])).rows[0];
  const before=await version();
  expect((await directed('task',id)).status).toBe(409);
  expect(await version()).toEqual(before);
  expect(hits).toEqual([]);
});

it.each([true,false])('定向按冻结选择核对嵌套执行者，原负责人匹配 %s',async matches=>{
  const id=await enqueue(repo);
  const actor=process.env.BRAIN_RUNNER_ID||`brain-tick-${process.pid}`;
  const selection={playbook:'bug-fix',source_revision:'a'.repeat(40),intent:'测试',acceptance:['检查'],executor:{actor:matches?actor:'other'}};
  await harness.pool.query('UPDATE tasks SET result=$2 WHERE id=$1',[id,{coding_pathway_selection:selection}]);
  const response=await directed('task',id);
  expect(response.status).toBe(matches?202:409);
  if(!matches) return expectNoWorkerRun(id);
  const {rows:[task]}=await harness.pool.query('SELECT claimed_by,result FROM tasks WHERE id=$1',[id]);
  expect(task.claimed_by).toBe(actor);
  expect(task.result.coding_pathway_selection).toEqual(selection);
  await vi.waitFor(()=>expect(fs.existsSync(path.join(root,'runs',id,response.body.run_id,'model-input.json'))).toBe(true));
});
