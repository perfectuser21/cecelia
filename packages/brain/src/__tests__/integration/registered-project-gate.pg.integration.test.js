import { managedExitProjectCases } from '../helpers/managed-exit-project-cases.js';
import { settledRunCases } from '../fixtures/settled-runs.js';
import { recordExit, interleaveWrite, exitFixtureSql } from '../fixtures/project-exit.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dispatchOwnerFixtureSql, privateFixtureDatabase } from '../fixtures/private-fixture-db.js';
import { directory } from '../../execution-directory/directory.js';
import { assertRegisteredCodingRoute } from '../../execution-directory/registered-coding-repository.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';
const pool = vi.hoisted(() => ({query:vi.fn()}));
vi.mock('../../db.js', () => ({ default:pool }));
vi.mock('../../actions.js', () => ({ updateTask:vi.fn(), createTask:vi.fn() }));
vi.mock('../../quarantine.js', () => ({ handleTaskFailure:vi.fn() }));
vi.mock('../../slot-allocator.js', () => ({ shouldBypassBackpressure:() => false }));
const aggregate = 'ce131cc2-1a0a-47e3-b6b8-08ad9ec4199f';
const repo = 'perfectuser21/zenithjoy-skills';
const otherRepo = 'perfectuser21/other-product';
const machine = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1';
const nodeVersion = randomUUID();
const grants = ['managed-coding-registered'].map(profile_id => ({profile_id,repo_scope:[repo],surface:'harness',
  provider:'codex',account_id:'team6',state:'active'}));
let fixture;
beforeEach(async () => {
  fixture = await privateFixtureDatabase('registeredprojectgate', async db => {
    await db.query(`CREATE TABLE tasks (
      id uuid PRIMARY KEY, title text, description text, prd_content text, status text, priority text DEFAULT 'P1',
      started_at timestamptz, updated_at timestamptz DEFAULT now(), queued_at timestamptz DEFAULT now(),
      created_at timestamptz DEFAULT now(), payload jsonb, task_type text, metadata jsonb DEFAULT '{}',
      project_id uuid, goal_id uuid, claimed_by text, claimed_at timestamptz, executor_kind text, result jsonb,
      pr_url text, error_message text, blocked_reason text, blocked_at timestamptz, blocked_until timestamptz);
      ${exitFixtureSql}
      CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text);
      CREATE TABLE work_routing_receipts (id uuid PRIMARY KEY, task_id uuid, anchor_generation integer DEFAULT 1,
        created_at timestamptz DEFAULT now(), repo text, pipeline text DEFAULT 'agent_development', map_scope jsonb,
        router_version text DEFAULT 'work-router-v1', work_kind text DEFAULT 'coding_mutation',
        canonical_task_type text DEFAULT 'codex_dev', orchestrator text DEFAULT 'codex-bridge',
        impact_contract_required boolean DEFAULT false, change_kind text DEFAULT 'bugfix',
        map_scope_validation_version text DEFAULT 'active-business-node-v1', supersedes_receipt_id uuid, evidence jsonb, source text, source_id text);
      CREATE TABLE system_registry(id uuid PRIMARY KEY,name text,metadata jsonb,status text);
      CREATE TABLE execution_nodes(machine_registry_id uuid PRIMARY KEY,canonical_id text,current_version_id uuid);
      CREATE TABLE execution_node_versions(id uuid PRIMARY KEY,state text,endpoints jsonb);
      CREATE TABLE execution_grants(id uuid PRIMARY KEY,node_version_id uuid,surface text,provider text,account_id text,
        repo_scope text[],profile_id text,state text,expires_at timestamptz,evidence_task_id uuid);
      CREATE TABLE initiative_runs(current_task_id uuid, phase text, orchestrator_version text);
      CREATE TABLE map_scope_repositories(scope_key text,repo text,adapter_config jsonb);
      CREATE TABLE map_projection_runs(id uuid PRIMARY KEY,scope_key text,status text);
      CREATE TABLE map_projection_nodes(run_id uuid,node_id text,node_type text,node_key text,attributes jsonb);
      ${dispatchOwnerFixtureSql}
      CREATE TABLE task_dependencies (from_task_id uuid, to_task_id uuid, edge_type text);
      CREATE TABLE harness_gap_dependencies (source_task_id uuid, status text);`);
    await db.query("INSERT INTO system_registry VALUES ($1,'M4','{}','active')",[machine]);
    await db.query("INSERT INTO execution_nodes VALUES ($1,'us-mac-m4',$2)",[machine,nodeVersion]);
    await db.query("INSERT INTO execution_node_versions VALUES ($1,'active',$2)",[nodeVersion,{worker:'http://localhost:5231/'}]);
    for (const physical of [repo, otherRepo]) {
      await db.query('INSERT INTO map_scope_repositories VALUES ($1,$1,$2)',[physical.split('/')[1],{source_repo:physical}]);
    }
    await db.query('INSERT INTO map_scope_repositories VALUES ($1,$1,$2)',['zenithjoy-workspace',{}]);
    for (const [scopeKey,nodes] of [
      ['zenithjoy-skills', [['skill_distribution',['distribution/index.js']],['skill_runtime',['runtime/index.js']]]],
      ['zenithjoy-workspace', [['customer_first_success',['apps/first-success.js']],['customer_onboarding',['apps/onboarding.js']]]],
    ]) {
      const run=randomUUID();
      await db.query("INSERT INTO map_projection_runs VALUES($1,$2,'active')",[run,scopeKey]);
      for (const [nodeKey,exactPaths] of nodes) await db.query(
        "INSERT INTO map_projection_nodes VALUES($1,$2,'capability',$3,$4)",
        [run,randomUUID().replaceAll('-','').repeat(2),nodeKey,{exact_paths:exactPaths,path_prefixes:[]}]);
    }
  });
  pool.query.mockImplementation((...args) => fixture.client.query(...args));
});
afterEach(async () => {
  pool.query.mockReset();
  await fixture?.close();
});
async function select(permissions=grants, revokeProfile=null) {
  for (const grant of permissions) {
    await fixture.client.query(`INSERT INTO execution_grants(id,node_version_id,surface,provider,account_id,
      repo_scope,profile_id,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [randomUUID(),nodeVersion,grant.surface,
      grant.provider,grant.account_id,grant.repo_scope,grant.profile_id,grant.state]);
  }
  const snapshot = await directory.refresh({pool:fixture.db});
  return directory.withSnapshot(snapshot, async () => {
    if (revokeProfile) {
      const updated = await fixture.client.query("UPDATE execution_grants SET state='revoked' WHERE profile_id=$1",[revokeProfile]);
      expect(updated.rowCount).toBe(1);
    }
    return selectNextDispatchableTask(null);
  });
}
async function task({project=aggregate,status='queued',type='codex_dev',payload={}}={}) {
  const id=randomUUID();
  await fixture.client.query('INSERT INTO tasks(id,title,project_id,status,task_type,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [id,'fixture',project,status,type,payload]);
  return id;
}
async function registered({project=aggregate,status='queued',receipt='current',physical=repo,headed=false,
  branch='cp-product',mapScope=['skill_distribution']}={}) {
  const receiptId=randomUUID();
  const evidence={registered_coding:true,base_ref:'refs/heads/main',base_repo:physical,base_sha:'a'.repeat(40),branch};
  const slug=physical.split('/')[1];
  const payload={...evidence,change_kind:'bugfix',work_kind:'coding_mutation',repo:slug,map_scope:mapScope,routing_receipt_id:receiptId};
  if (headed) {
    delete payload.registered_coding;
    delete evidence.registered_coding;
    payload.headed_manual=true;
  }
  const id=await task({project,status,type:headed?'dev':'codex_dev',payload});
  if(receipt!=='missing') {
    await fixture.client.query('INSERT INTO work_routing_receipts(id,task_id,repo,map_scope,evidence) VALUES($1,$2,$3,$4,$5)',
      [receiptId,id,slug,JSON.stringify(payload.map_scope),receipt==='mismatch'?{...evidence,branch:'cp-false'}:evidence]);
  }
  if (headed) await fixture.client.query(`UPDATE work_routing_receipts SET pipeline='headed_development',
    canonical_task_type='dev',orchestrator='headed-session',impact_contract_required=true WHERE id=$1`,[receiptId]);
  if(receipt==='superseded') {
    await fixture.client.query('INSERT INTO work_routing_receipts(id,task_id,repo,evidence,anchor_generation,supersedes_receipt_id) VALUES($1,$2,$3,$4,2,$5)',
      [randomUUID(),id,slug,evidence,receiptId]);
  }
  return id;
}
async function otherProjectWork(project=aggregate) {
  return registered({project,status:'in_progress',physical:otherRepo});
}

it.each([['既有聚合项目',aggregate],['新建项目',randomUUID()]])('%s 跨仓在途编码时可派发正式登记原单', async (_name,project) => {
  await otherProjectWork(project);
  const id=await registered({project});
  const {rows:[candidate]}=await fixture.client.query('SELECT * FROM tasks WHERE id=$1',[id]);
  await expect(assertRegisteredCodingRoute(fixture.client,candidate,repo)).resolves.toMatchObject({task_id:id});
  expect((await select())?.id).toBe(id);
});

it('同仓在途编码继续互斥', async () => {
  await registered({status:'in_progress'});
  await registered();
  expect(await select()).toBeNull();
});

it('同仓正式受管编码在不同分支且冻结范围不相交时可并行', async () => {
  await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  const id=await registered({branch:'cp-scope-b',mapScope:['skill_runtime']});
  expect((await select())?.id).toBe(id);
});

it.each([
  ['同一分支','cp-scope-a',['skill_runtime']],
  ['范围重叠','cp-scope-b',['skill_distribution']],
  ['候选范围为空','cp-scope-b',[]],
])('同仓正式受管编码在%s时保持互斥', async (_name,branch,mapScope) => {
  await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  await registered({branch,mapScope});
  expect(await select()).toBeNull();
});

it('业务范围不同但受信文件写集重叠时保持互斥', async () => {
  await fixture.client.query(`UPDATE map_projection_nodes SET attributes=$2
    WHERE node_key=$1`,['skill_runtime',{exact_paths:['distribution/index.js'],path_prefixes:[]}]);
  await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  await registered({branch:'cp-scope-b',mapScope:['skill_runtime']});
  expect(await select()).toBeNull();
});

it.each([
  ['没有投影节点','unknown-scope'],
  ['仅有目录前缀','prefix-scope'],
])('同仓任务%s时保持互斥', async (_name,scope) => {
  if(scope==='prefix-scope') {
    const {rows:[run]}=await fixture.client.query("SELECT id FROM map_projection_runs WHERE scope_key='zenithjoy-skills'");
    await fixture.client.query("INSERT INTO map_projection_nodes VALUES($1,$2,'capability',$3,$4)",
      [run.id,randomUUID().replaceAll('-','').repeat(2),scope,{exact_paths:['safe.js'],path_prefixes:['packages/']}]);
  }
  await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  await registered({branch:'cp-scope-b',mapScope:[scope]});
  expect(await select()).toBeNull();
});

it('同仓在途任务的收据已被替换时保持互斥', async () => {
  const peer=await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  const {rows:[current]}=await fixture.client.query('SELECT * FROM work_routing_receipts WHERE task_id=$1',[peer]);
  await fixture.client.query(`INSERT INTO work_routing_receipts
    (id,task_id,anchor_generation,repo,map_scope,evidence,supersedes_receipt_id)
    VALUES($1,$2,2,$3,$4,$5,$6)`,[randomUUID(),peer,current.repo,
    JSON.stringify(current.map_scope),JSON.stringify(current.evidence),current.id]);
  await registered({branch:'cp-scope-b',mapScope:['skill_runtime']});
  expect(await select()).toBeNull();
});

it('同仓独立单按状态顺序领取且不会重复返回已领取任务', async () => {
  const first=await registered({branch:'cp-scope-a',mapScope:['skill_distribution']});
  const second=await registered({branch:'cp-scope-b',mapScope:['skill_runtime']});
  expect((await select())?.id).toBe(first);
  await fixture.client.query("UPDATE tasks SET status='in_progress' WHERE id=$1",[first]);
  expect((await select())?.id).toBe(second);
});

async function runIsolatedFixture(worktree) {
  const started=performance.now();
  const marker=join(worktree,'execution.json');
  const script=`const fs=require('node:fs');const marker=process.argv[1];const started=Date.now();
    setTimeout(()=>{fs.writeFileSync(marker,JSON.stringify({started,ended:Date.now()}));},100);`;
  await new Promise((resolve,reject) => {
    const child=spawn(process.execPath,['-e',script,marker],{cwd:worktree,stdio:'ignore'});
    child.once('error',reject);
    child.once('exit',(code,signal) => code===0 ? resolve() : reject(new Error(`fixture exited ${code ?? signal}`)));
  });
  const ended=performance.now();
  const artifact=JSON.parse(await readFile(marker,'utf8'));
  expect(artifact.ended-artifact.started).toBeGreaterThanOrEqual(90);
  return {started,ended};
}

it('隔离环境中的两张独立模拟单在五轮实测中快速启动且真实执行区间重叠', async () => {
  const samples=[];
  for(let round=0;round<5;round++){
    const sandbox=await mkdtemp(join(tmpdir(),'managed-dispatch-overlap-'));
    const project=randomUUID();
    const queuedAt=performance.now();
    try {
      const worktrees=[join(sandbox,'a'),join(sandbox,'b')];
      await Promise.all(worktrees.map(path => mkdtemp(`${path}-`))).then(paths => worktrees.splice(0,2,...paths));
      const {rows:[run]}=await fixture.client.query("SELECT id FROM map_projection_runs WHERE scope_key='zenithjoy-skills'");
      for(const side of ['a','b']) await fixture.client.query(
        "INSERT INTO map_projection_nodes VALUES($1,$2,'capability',$3,$4)",
        [run.id,randomUUID().replaceAll('-','').repeat(2),`scope-${side}-${round}`,
          {exact_paths:[`sandbox/${side}-${round}.txt`],path_prefixes:[]}]);
      const first=await registered({project,branch:`cp-overlap-a-${round}`,mapScope:[`scope-a-${round}`]});
      const second=await registered({project,branch:`cp-overlap-b-${round}`,mapScope:[`scope-b-${round}`]});
      expect((await select())?.id).toBe(first);
      const firstRun=runIsolatedFixture(worktrees[0]);
      await fixture.client.query("UPDATE tasks SET status='in_progress' WHERE id=$1",[first]);
      expect((await select())?.id).toBe(second);
      const secondRun=runIsolatedFixture(worktrees[1]);
      const [a,b]=await Promise.all([firstRun,secondRun]);
      samples.push({
        first_start_ms:a.started-queuedAt,
        second_start_ms:b.started-queuedAt,
        overlap_ms:Math.min(a.ended,b.ended)-Math.max(a.started,b.started),
      });
      await fixture.client.query("UPDATE tasks SET status='completed' WHERE id=ANY($1)",[[first,second]]);
    } finally {
      await rm(sandbox,{recursive:true,force:true});
    }
  }
  expect(samples.every(sample=>sample.second_start_ms<1000&&sample.overlap_ms>20)).toBe(true);
  console.log('managed project overlap evidence',JSON.stringify(samples));
});

it.each(['failed','completed'])('同仓任务进入 %s 终态后释放项目互斥', async status => {
  const active=await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  const next=await registered({branch:'cp-scope-a',mapScope:['skill_distribution']});
  expect(await select()).toBeNull();
  await fixture.client.query('UPDATE tasks SET status=$2 WHERE id=$1',[active,status]);
  expect((await select())?.id).toBe(next);
});

it('刷新执行目录后仍从数据库收据判定同仓隔离', async () => {
  await registered({status:'in_progress',branch:'cp-scope-a',mapScope:['skill_distribution']});
  const id=await registered({branch:'cp-scope-b',mapScope:['skill_runtime']});
  await directory.refresh({pool:fixture.db});
  expect((await select())?.id).toBe(id);
});

it('无法确认在途任务路由时保持项目互斥', async () => {
  const project=randomUUID();
  await task({project,status:'in_progress',type:'research'});
  await registered({project});
  expect(await select()).toBeNull();
});

it('同仓旧 headed 开发仍互斥', async () => {
  await registered({status:'in_progress',headed:true});
  await registered();
  expect(await select()).toBeNull();
});

it('已证实只读的同仓评审不占用开发范围', async () => {
  const receipt=randomUUID();
  const payload={repo:repo.split('/')[1],work_kind:'coding_review',routing_receipt_id:receipt};
  const peer=await task({status:'in_progress',type:'code_review',payload});
  await fixture.client.query(`INSERT INTO work_routing_receipts(id,task_id,repo,work_kind,change_kind,pipeline,
    canonical_task_type,orchestrator,map_scope,impact_contract_required,evidence)
    VALUES($1,$2,$3,'coding_review',NULL,'code_review','code_review','code_review','[]',false,$4)`,
  [receipt,peer,payload.repo,{mutation_intent:'read_only'}]);
  const id=await registered();
  expect((await select())?.id).toBe(id);
});

it('登记仓不能使用与受保护路由收据不同的业务范围', async () => {
  await otherProjectWork();
  const id=await registered();
  await fixture.client.query("UPDATE tasks SET payload=jsonb_set(payload,'{map_scope}',$2) WHERE id=$1",
    [id,JSON.stringify(['another_scope'])]);
  expect(await select()).toBeNull();
});

it.each(['missing','mismatch','superseded'])('拒绝 %s 的路由收据',async receipt => {
  await otherProjectWork();
  await registered({receipt});
  expect(await select()).toBeNull();
});

it('撤去单仓开发授权时保持互斥',async () => {
  await otherProjectWork();
  await registered();
  expect(await select([])).toBeNull();
});

it('跨仓授权不能代替精确单仓权限',async () => {
  await otherProjectWork();
  await registered();
  expect(await select(grants.map(g=>({...g,repo_scope:[repo,'perfectuser21/other-product']})))).toBeNull();
});

it('登记仓仍受未完成的任务依赖约束',async () => {
  const dependency=await task({status:'in_progress',type:'research'});
  const id=await registered();
  await fixture.client.query('INSERT INTO task_dependencies VALUES($1,$2,$3)',[id,dependency,'hard']);
  expect(await select()).toBeNull();
});

const workspace = 'perfectuser21/zenithjoy-workspace';
const workspaceGrants = ['managed-coding-workspace'].map(profile_id => ({
  profile_id, repo_scope: [workspace], surface: 'harness', provider: 'codex', account_id: 'team6', state: 'active',
}));

async function workspaceTask({ status = 'queued', branch = 'cp-workspace-product',
  mapScope = ['customer_first_success'], receiptBranch = branch } = {}) {
  const receiptId = randomUUID();
  const payload = {
    repo: 'zenithjoy-workspace', base_repo: workspace, base_ref: 'refs/heads/main', base_sha: 'd'.repeat(40), branch,
    work_kind: 'coding_mutation', change_kind: 'bugfix', map_scope: mapScope, routing_receipt_id: receiptId,
  };
  const id = await task({ status, payload });
  await fixture.client.query(`INSERT INTO work_routing_receipts
    (id,task_id,repo,map_scope,evidence,pipeline,orchestrator)
    VALUES($1,$2,$3,$4,$5,'agent_development','codex-bridge')`, [
    receiptId, id, payload.repo, JSON.stringify(payload.map_scope),
    { branch: receiptBranch, base_sha: payload.base_sha },
  ]);
  return id;
}

it('Workspace 历史收据没有 base_ref 时凭本仓开发授权可与其他仓并行', async () => {
  await otherProjectWork();
  const id = await workspaceTask();
  expect((await select(workspaceGrants))?.id).toBe(id);
});

it('同一 Workspace 的另一张在途原单保持互斥', async () => {
  await workspaceTask({status: 'in_progress'});
  await workspaceTask();
  expect(await select(workspaceGrants)).toBeNull();
});

it('同一 Workspace 的隔离分支和不相交范围可并行', async () => {
  await workspaceTask({status:'in_progress',branch:'cp-workspace-a',mapScope:['customer_first_success']});
  const id=await workspaceTask({branch:'cp-workspace-b',mapScope:['customer_onboarding']});
  expect((await select(workspaceGrants))?.id).toBe(id);
});

it.each([
  ['仅有旧验收权限', [{...workspaceGrants[0],profile_id:'managed-coding-qa'}]],
  ['开发借用登记仓 profile', grants.map(g => ({...g, repo_scope: [workspace]}))],
  ['开发范围超过单仓', [{...workspaceGrants[0], repo_scope: [workspace, repo]}]],
])('Workspace 不接受 %s 的授权', async (_name, permissions) => {
  await otherProjectWork();
  await workspaceTask();
  expect(await select(permissions)).toBeNull();
});

it('Workspace 收据冻结的分支与候选不一致时拒绝', async () => {
  await otherProjectWork();
  await workspaceTask({receiptBranch: 'cp-another-workspace-product'});
  expect(await select(workspaceGrants)).toBeNull();
});

it.each([
  ['登记仓开发',registered,grants,grants[0].profile_id],
  ['Workspace 开发',workspaceTask,workspaceGrants,workspaceGrants[0].profile_id],
])('%s 权限已撤销时不沿用尚未过期的旧快照', async (_name,candidate,permissions,revokeProfile) => {
  await otherProjectWork();
  await candidate();
  expect(await select(permissions,revokeProfile)).toBeNull();
});

async function pendingExit(repo = 'perfectuser21/cecelia') {
  const id = repo === 'perfectuser21/cecelia'
    ? await task({status:'in_progress',payload:{repo:'cecelia',base_repo:repo,base_sha:'a'.repeat(40),
      branch:'cp-previous',work_kind:'coding_mutation',run_status:'triggered'}})
    : await registered({status:'in_progress',branch:'cp-previous',physical:repo});
  return recordExit(fixture.createPool(3), id, repo);
}
it.each(['普通','登记仓'])('%s 派发释放已退出的项目位置并保留交接证据', async kind => {
  const {id,db} = await pendingExit(kind === '普通' ? undefined : repo);
  const read = async () => (await db.query(`SELECT to_jsonb(t) AS task,to_jsonb(r) AS run,to_jsonb(e) AS event
    FROM tasks t JOIN task_runs r ON r.task_id=t.id JOIN task_events e ON e.task_id=t.id WHERE t.id=$1`,[id])).rows;
  const before = await read();
  expect(before).toHaveLength(1);
  const next = kind === '普通' ? await task({payload:{repo:'cecelia'}}) : await registered();
  expect((await select())?.id).toBe(next);
  expect(await read()).toEqual(before);
});

it.each([
  ['缺少退出证明', "UPDATE task_runs SET result='{}' WHERE task_id=$1"],
  ['退出码为零', "UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,exit_code}','0') WHERE task_id=$1"],
  ['启动账号漂移', "UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,account_id}','\"team1\"') WHERE task_id=$1"],
  ['执行者改变', "UPDATE tasks SET claimed_by='other' WHERE id=$1"],
  ['重新领取', "UPDATE tasks SET claimed_at=claimed_at+interval '1s' WHERE id=$1"],
  ['运行改变', "UPDATE tasks SET payload=payload-'current_run_id' WHERE id=$1"],
  ['非受管执行', "UPDATE tasks SET executor_kind=NULL WHERE id=$1"],
  ['候选缺失', "UPDATE tasks SET result='{}' WHERE id=$1"],
  ['候选来自其他原单', "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,task_id}',to_jsonb(gen_random_uuid())) WHERE id=$1"],
  ['候选运行漂移', "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,current_run_id}',to_jsonb(gen_random_uuid())) WHERE id=$1"],
  ['候选执行者缺失', "UPDATE tasks SET result=result#-'{ship_candidate,actor}' WHERE id=$1"],
  ['异仓候选', "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,repo}','\"other/repo\"') WHERE id=$1"],
  ['存在其他运行', "INSERT INTO task_runs(task_id,run_id,status) VALUES($1,gen_random_uuid()::text,'running')"],
  ['未处理回调', "INSERT INTO callback_queue(task_id) VALUES($1)"],
  ['活跃租约', "INSERT INTO task_leases(task_id,lease_until) VALUES($1,now()+interval '1 hour')"],
  ['容量占用', "INSERT INTO capacity_reservations VALUES($1,'active')"],
  ['活跃控制会话', "INSERT INTO kernel_controller_sessions VALUES($1,'active')"],
  ['另有接管', "INSERT INTO headed_task_takeovers VALUES($1)"],
])('%s 时继续占用项目位置', async (_reason,sql) => {
  const {id,db} = await pendingExit(repo);
  await db.query(sql,[id]);
  await registered();
  await task();
  expect(await select()).toBeNull();
});

it('选单后出现回调时拒绝领取，已处理后可重新选择和领取', async () => {
  const {claimDispatchCandidate} = await import('../../lib/project-dispatch.js');
  const {id,db} = await pendingExit();
  const next = await task();
  const selected = await select();
  expect(selected?.id).toBe(next);
  await db.query('INSERT INTO callback_queue(task_id) VALUES($1)',[id]);
  expect((await claimDispatchCandidate(db,selected,'runner')).rows).toHaveLength(0);
  await db.query('UPDATE callback_queue SET processed_at=now() WHERE task_id=$1',[id]);
  expect((await claimDispatchCandidate(db,await select([]),'runner')).rows[0].id).toBe(next);
});

it('同项目两个重叠候选并发领取只有一个成功，已领取未启动期间继续互斥', async () => {
  const {claimDispatchCandidate} = await import('../../lib/project-dispatch.js');
  const {db} = await pendingExit();
  const ids = [await task(), await task()];
  const candidates = await Promise.all(ids.map(id => selectNextDispatchableTask(null,ids.filter(other => other !== id))));
  expect(candidates.map(t => t?.id)).toEqual(ids);
  const results = await Promise.all(candidates.map((t,i) => claimDispatchCandidate(db,t,`runner-${i}`)));
  expect(results.flatMap(result => result.rows)).toHaveLength(1);
  expect((await db.query("SELECT id FROM tasks WHERE status='queued' AND claimed_by IS NOT NULL")).rows).toHaveLength(1);
  expect(await select()).toBeNull();
});

it.each(['运行锁','未提交回调'])('登记仓遇到%s时拒绝选择与领取，放锁后恢复', async kind => {
  const {claimDispatchCandidate} = await import('../../lib/project-dispatch.js');
  const {id,run,db} = await pendingExit(repo);
  const next = await registered();
  const candidate = await select();
  expect(candidate?.id).toBe(next);
  const writer = await db.connect();
  try {
    await writer.query('BEGIN');
    if (kind === '运行锁') await writer.query('SELECT * FROM task_runs WHERE run_id=$1 FOR UPDATE',[run]);
    else await writer.query('INSERT INTO callback_queue(task_id,run_id) VALUES($1,$2)',[id,run]);
    expect(await select([])).toBeNull();
    expect((await claimDispatchCandidate(db,candidate,'runner')).rows).toHaveLength(0);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  expect((await claimDispatchCandidate(db,await select([]),'runner')).rows[0].id).toBe(next);
});

it.each([
  ['领取前已提交', 'UPDATE tasks SET claimed_by', false],
  ['退出查证时未提交', 'SELECT tasks.id, r.run_id', true],
  ['退出查证时已提交', 'SELECT tasks.id, r.run_id', false],
  ['取锁前已提交', "SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'", false],
])('另一连接回调%s时拒绝领取并保留原队列', async (_kind,statement,pending) => {
  const {claimDispatchCandidate} = await import('../../lib/project-dispatch.js');
  const {id,db} = await pendingExit();
  const next = await task();
  const selected = await select();
  expect(selected?.id).toBe(next);
  if (pending) await fixture.client.query('BEGIN');
  const pool = interleaveWrite(db,statement,() => fixture.client.query('INSERT INTO callback_queue(task_id) VALUES($1)',[id]));
  const result = await claimDispatchCandidate(pool,selected,'runner');
  expect((await fixture.client.query('SELECT * FROM callback_queue WHERE task_id=$1 AND processed_at IS NULL',[id])).rowCount).toBe(1);
  expect(result.rows).toHaveLength(0);
  expect((await db.query('SELECT status,claimed_by,claimed_at FROM tasks WHERE id=$1',[next])).rows)
    .toEqual([{status:'queued',claimed_by:null,claimed_at:null}]);
});
settledRunCases({ pendingExit, task, select, pool });

managedExitProjectCases({ fixture: () => fixture, task, select, pendingExit });
