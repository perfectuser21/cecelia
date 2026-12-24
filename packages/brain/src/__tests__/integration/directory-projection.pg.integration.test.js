import { verifyDirectoryHistory } from './directory-history.fixture.js';
import { verifyDirectoryDeadline, verifyDirectoryRollback } from './directory-deadline.fixture.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { projectDirectoryPage, runDirectoryProjection } from '../../projection/directory-projector.js';
import { loadDirectorySource, buildDirectoryRows } from '../../projection/directory-source.js';
import { configureDirectoryProjection } from '../../projection/directory-config.js';
import { runtimeFixture,fixtureEntityId } from '../../projection/__tests__/directory-runtime.fixture.js';

let client, schema;
beforeEach(async () => {
  if (!(DB_DEFAULTS.database === 'cecelia_scratch' || process.env.CI === 'true' && DB_DEFAULTS.database === 'cecelia_test')) throw new Error('仅允许scratch/CI隔离库');
  client = new pg.Client(DB_DEFAULTS); await client.connect();
  // 空、小型私有夹具缺少生产统计，估计代价会触发 Linux LLVM JIT 编译；
  // 仅关闭本测试连接的 JIT，全部验收 SQL 和真实 PostgreSQL 边仍照常执行。
  await client.query('SET jit=off');
  expect((await client.query('SELECT current_database() AS name')).rows[0].name).toBe(DB_DEFAULTS.database);
  schema = `directory_${randomUUID().replaceAll('-', '')}`;
  await client.query(`CREATE SCHEMA ${schema}`); await client.query(`SET search_path TO ${schema}`);
  await client.query(`CREATE TABLE projection_links(target text,entity_type text,entity_id uuid,external_id text,content_hash text,
    last_synced_at timestamptz,updated_at timestamptz DEFAULT now(),UNIQUE(target,entity_type,entity_id),UNIQUE(target,external_id));
    CREATE TABLE areas(id uuid,name text,notion_id text);
    CREATE TABLE value_streams(id uuid,name text,kind text,area_id uuid,parent_journey_id uuid);
    CREATE TABLE capabilities(id uuid,name text,kind text,area_id uuid,parent_journey_id uuid);
    CREATE TABLE workflows(id uuid,name text,key text,capability_id uuid);
    CREATE TABLE tasks(id uuid,title text,status text,notion_id text,created_at timestamptz DEFAULT now(),parent_task_id uuid,payload jsonb DEFAULT '{}'::jsonb,result jsonb DEFAULT '{}'::jsonb);
    CREATE TABLE task_runs(id uuid,run_id text,task_id uuid,workflow_id uuid,started_at timestamptz,ended_at timestamptz,status text,result jsonb DEFAULT '{}'::jsonb,context jsonb DEFAULT '{}'::jsonb,notion_id text,notion_synced_at timestamptz);
    CREATE TABLE runs(id uuid,run_id text,workflow_id uuid,started_at timestamptz,ended_at timestamptz,outcome text,duration_ms bigint,notion_id text,
      detail jsonb DEFAULT '{}'::jsonb,header_source text,executor_id text);
    CREATE TABLE recurring_tasks(id uuid,title text,is_active boolean,cron_expression text,template jsonb);
    CREATE TABLE run_definition_bindings(run_id text,workflow_id uuid,workflow_definition_version_id uuid);
    CREATE TABLE ops_schedule_entries(workflow_id uuid,label text,schedule_desc text,enabled boolean,last_status text,last_run_at timestamptz,source text);
    CREATE TABLE v_workflow_run_stats(workflow_id uuid,time_window text,runs int,failed int,success_rate numeric,avg_duration_ms int,last_started_at timestamptz);
    CREATE TABLE workflow_definition_versions(id uuid,workflow_id uuid,payload jsonb,source_repo text,source_path text,source_commit text,created_at timestamptz);
    CREATE TABLE activity_definition_versions(id uuid,activity_id uuid,payload jsonb,source_repo text,source_path text,source_commit text);
    CREATE TABLE activities(id uuid,name text,workflow_id uuid);
    CREATE TABLE steps(id uuid,key text,activity_id uuid,active boolean,step_order int);
    CREATE TABLE workflow_activity_refs(workflow_id uuid,activity_id uuid,slot_key text,sequence_no int,active boolean);
    CREATE TABLE activity_cells(step_id uuid,cell_key text,cell_status text,parent_cell_key text);
    CREATE TABLE warehouse_items(id uuid,name text);
    CREATE TABLE activity_uses(activity_id uuid,item_id uuid,role text);
    CREATE TABLE activity_judgments(id bigint GENERATED ALWAYS AS IDENTITY,activity_id uuid,verdict text,consecutive_green int,required_green int,judged_at timestamptz,converged boolean DEFAULT false,report jsonb DEFAULT '{}'::jsonb);
    CREATE TABLE activity_versions(id uuid PRIMARY KEY,activity_id uuid,version_no int);
    CREATE TABLE activity_version_builds(build_id uuid,activity_id uuid,activity_version_id uuid);
    CREATE TABLE activity_release_state(activity_id uuid PRIMARY KEY,production_version_id uuid);
    CREATE TABLE activity_release_events(id bigint GENERATED ALWAYS AS IDENTITY,activity_id uuid,kind text,to_version_id uuid,gate jsonb);
    CREATE TABLE notion_map_node_pages(scope text,node_key text,notion_id text,archived_at timestamptz);
    CREATE TABLE map_projection_runs(id uuid,scope_key text,status text);
    CREATE TABLE map_projection_nodes(run_id uuid,node_key text,node_type text,name text,attributes jsonb);
    CREATE TABLE projection_targets(target text PRIMARY KEY,enabled boolean,config jsonb,last_success_at timestamptz,last_error text,updated_at timestamptz);
    CREATE TABLE notion_projection_map(notion_db_id text,title text,face text,brain_table text,direction text,vessel text,status text,space text);`);
});
afterEach(async () => { if (client) { await client.query('ROLLBACK'); if (schema) await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end(); } });
describe('六层目录真实PG边界', () => {
  it('目录过滤冷历史时不逐行读取外置字段，保留活跃、边界和跨流程任务', () => verifyDirectoryHistory(client));
  it('目录保留连接原有的更短超时，并在取消后回滚事务', () => verifyDirectoryRollback(client, schema));
  it('目录 SQL 到期取消，释放连接和锁，下一轮从原游标推进', () => verifyDirectoryDeadline(client, schema));
  it('真PG价值流与能力改名更新原页摘要，标题读回失败不刷新收据，重试后幂等', async () => {
    const f=runtimeFixture(), vs=fixtureEntityId(22), cap=fixtureEntityId(23), area=fixtureEntityId(21);
    await client.query('CREATE TABLE working_memory(key text PRIMARY KEY,value_json jsonb,updated_at timestamptz)');
    await client.query('INSERT INTO areas VALUES($1,$2,$3)',[area,'组织',fixtureEntityId(41)]);
    await client.query("INSERT INTO value_streams VALUES($1,'产品','value_stream',$2,NULL)",[vs,area]);
    await client.query("INSERT INTO capabilities VALUES($1,'能力','capability',$2,$3)",[cap,area,vs]);
    await client.query("INSERT INTO map_projection_runs VALUES($1,'cecelia','active')",[randomUUID()]);
    const run=(await client.query('SELECT id FROM map_projection_runs')).rows[0].id;
    await client.query("INSERT INTO map_projection_nodes VALUES($1,'product','value_stream','产品',$2)",[run,{journey_id:vs}]);
    await client.query("INSERT INTO notion_map_node_pages VALUES('cecelia','product',$1,NULL)",[fixtureEntityId(42)]);
    await client.query("INSERT INTO projection_targets(target,enabled,config) VALUES('notion-directory',true,$1)",[f.config]);
    const pool={connect:async()=>({query:client.query.bind(client),release(){}})};
    const execute=(notionReq=f.notionReq)=>runDirectoryProjection(pool,{token:'test',notionReq,force:true,bodies:null});
    expect((await execute()).failed).toBe(0);
    const initial=(await client.query("SELECT entity_id,external_id,content_hash FROM projection_links WHERE target='notion-directory' AND entity_id=ANY($1::uuid[]) ORDER BY entity_id",[[vs,cap]])).rows;
    expect(initial).toHaveLength(2);
    await client.query("UPDATE value_streams SET name='新版产品' WHERE id=$1",[vs]);
    await client.query("UPDATE capabilities SET name='新版能力' WHERE id=$1",[cap]);
    // 显式绑定验证仍要求地图节点与来源同名。
    await client.query("UPDATE map_projection_nodes SET name='新版产品' WHERE node_key='product'");
    let stale=true;
    const calls=[];
    const notionReq=async (...args)=>{
      if(args[1]===`/pages/${initial.find(x=>x.entity_id===cap).external_id}`) calls.push(args[2]);
      const page=await f.notionReq(...args);
      if(stale&&args[2]==='GET'&&args[1]===`/pages/${initial.find(x=>x.entity_id===cap).external_id}`)
        page.properties['名称']={title:[{text:{content:'能力'}}]};
      return page;
    };
    const failure=await execute(notionReq);
    expect(failure).toMatchObject({status:'failed'});
    expect(calls).toEqual(expect.arrayContaining(['PATCH','GET']));
    expect(calls.indexOf('PATCH')).toBeLessThan(calls.lastIndexOf('GET'));
    expect(failure.errors).toContainEqual(expect.objectContaining({id:cap,code:'目录属性读回不一致: 名称'}));
    const partial=(await client.query("SELECT entity_id,external_id,content_hash FROM projection_links WHERE target='notion-directory' AND entity_id=ANY($1::uuid[]) ORDER BY entity_id",[[vs,cap]])).rows;
    expect(partial.find(x=>x.entity_id===cap).content_hash).toBe(initial.find(x=>x.entity_id===cap).content_hash);
    stale=false;
    expect((await execute(notionReq)).failed).toBe(0);
    const updated=(await client.query("SELECT entity_id,external_id,content_hash FROM projection_links WHERE target='notion-directory' AND entity_id=ANY($1::uuid[]) ORDER BY entity_id",[[vs,cap]])).rows;
    for(const row of updated){
      const before=initial.find(x=>x.entity_id===row.entity_id);
      expect(row.external_id).toBe(before.external_id);
      expect(row.content_hash).not.toBe(before.content_hash);
    }
    expect(f.pages.get(updated.find(x=>x.entity_id===vs).external_id).properties['名称'].title[0].text.content).toBe('新版产品');
    expect(f.pages.get(updated.find(x=>x.entity_id===cap).external_id).properties['名称'].title[0].text.content).toBe('新版能力');
    f.writes.length=0;
    expect((await execute()).failed).toBe(0);
    expect(f.writes.filter(x=>x.path.startsWith('/pages/'))).toEqual([]);
    expect((await client.query("SELECT entity_id,external_id,content_hash FROM projection_links WHERE target='notion-directory' AND entity_id=ANY($1::uuid[]) ORDER BY entity_id",[[vs,cap]])).rows).toEqual(updated);
  });
  it('超过20条legacy仅采样明细，遗漏聚合同源补齐七天统计并排除task_runs重复',async()=>{
    const workflow=randomUUID(),task=randomUUID();
    await client.query("INSERT INTO workflows VALUES($1,'大量真实运行','many-runs',NULL)",[workflow]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms)
      SELECT gen_random_uuid(),'legacy-'||n,$1,now()-n*interval '1 minute',now()-n*interval '1 minute'+n*interval '1 second','pass',n*1000
      FROM generate_series(1,25) n`,[workflow]);
    await client.query("INSERT INTO tasks(id,title,status,payload) VALUES($1,'失败尝试','failed',$2)",[task,{workflow_id:workflow}]);
    await client.query(`INSERT INTO task_runs(id,run_id,task_id,workflow_id,started_at,ended_at,status)
      VALUES($1,'dedup',$2,$3,now()-interval '1 hour',now()-interval '1 hour'+interval '1 second','failed')`,[randomUUID(),task,workflow]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms)
      VALUES($1,'dedup',$2,now()-interval '1 hour',now()-interval '1 hour'+interval '1 second','pass',1000)`,[randomUUID(),workflow]);
    const unboundTask=randomUUID();
    await client.query("INSERT INTO tasks(id,title,status) VALUES($1,'无Workflow尝试','completed')",[unboundTask]);
    await client.query(`INSERT INTO task_runs(id,run_id,task_id,started_at,ended_at,status)
      VALUES($1,'unbound-native',$2,now()-interval '2 hours',now()-interval '2 hours'+interval '1 second','success')`,[randomUUID(),unboundTask]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms)
      VALUES($1,'unbound-native',$2,now()-interval '2 hours',now()-interval '2 hours'+interval '1 second','pass',1000)`,[randomUUID(),workflow]);
    const source=await loadDirectorySource(client);
    expect(source.run_records.filter(r=>r.ledger==='runs')).toHaveLength(20);
    expect(source.run_records.filter(r=>r.run_id==='dedup')).toHaveLength(1);
    expect(source.run_summaries).toEqual([expect.objectContaining({workflow_id:workflow,runs7:6,success7:6,duration_count:6,duration_total_ms:116000})]);
    const observed=buildDirectoryRows(source).find(r=>r.id===workflow).workflowObservation;
    expect(observed.stats).toMatchObject({runs7:27,success7:26,failed7:1,success_rate:26/27});
    expect(observed.stats.avg_duration_ms).toBeCloseTo(327000/27);
  });
  it('目录读取大量回执时不把运行明细写入PG临时文件', async () => {
    const workflow = randomUUID(), version = randomUUID(), task = randomUUID();
    await client.query('BEGIN');
    await client.query("SET LOCAL work_mem = '512kB'");
    await client.query(`ALTER TABLE task_runs ADD PRIMARY KEY (id), ALTER COLUMN result SET STORAGE PLAIN;
      ALTER TABLE runs ADD PRIMARY KEY (id), ALTER COLUMN detail SET STORAGE PLAIN`);
    await client.query("INSERT INTO workflows VALUES($1,'运行','workflow_assembly_reconcile.internal',NULL)", [workflow]);
    await client.query("INSERT INTO tasks(id,title,status,payload) VALUES($1,'任务','completed',jsonb_build_object('workflow_id',$2::text))", [task, workflow]);
    await client.query(`INSERT INTO task_runs(id,run_id,task_id,started_at,ended_at,status,result)
      SELECT gen_random_uuid(),'task-'||n,$1,now()-n*interval '1 minute',now(),'success',
        jsonb_build_object('business_receipt','{"status":"deferred"}'::jsonb,'padding',repeat(md5(n::text),32))
      FROM generate_series(1,1200) n`, [task]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms,detail)
      SELECT gen_random_uuid(),'legacy-'||n,$1,now()-n*interval '1 minute',now(),'pass',1000,
        jsonb_build_object('padding',repeat(md5(n::text),32))
      FROM generate_series(1,1600) n`, [workflow]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms)
      VALUES (gen_random_uuid(),'task-1',$1,now()-interval '1 second',now(),'pass',1000)`, [workflow]);
    const protocol = 'workflow-assembly-native-v1';
    await client.query('INSERT INTO workflow_definition_versions(id,workflow_id,payload) VALUES($1,$2,$3)',
      [version, workflow, { protocol, contract: { key: 'workflow_assembly_reconcile.internal', version: '1.0.0' } }]);
    await client.query(`UPDATE runs SET header_source='owner',executor_id='brain-native-maintenance',
      detail=detail || jsonb_build_object('protocol',$1::text,'workflow_definition_version_id',$2::text) WHERE run_id='legacy-1'`,
      [protocol, version]);
    await client.query('ANALYZE');
    const source = await loadDirectorySource({ query: async sql => {
      const { rows: [planRow] } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
      expect(planRow['QUERY PLAN'][0].Plan['Temp Written Blocks']).toBe(0);
      return client.query(sql);
    } });
    expect(source.run_records).toHaveLength(1220);
    expect(source.run_records.some(r => r.result?.padding)).toBe(false);
    expect(source.run_records.filter(r => r.run_id === 'task-1')).toEqual([
      expect.objectContaining({ ledger: 'task_runs', result: expect.objectContaining({ business_receipt: { status: 'deferred' } }) }),
    ]);
    expect(source.run_records.find(r => r.run_id === 'legacy-1').context.bound_definition).toMatchObject({ id: version, version: '1.0.0' });
    expect(source.run_summaries).toEqual([expect.objectContaining({ workflow_id: workflow, runs7: 1580, success7: 1580 })]);
  });
  it('真实PG合并双运行账按run_id去重；deferred exit0与批次派发、排队和未来记录分开',async()=>{
    const phone=randomUUID(),batch=randomUUID(),phoneTask=randomUUID(),batchTask=randomUUID(),queued=randomUUID();
    await client.query("INSERT INTO workflows VALUES($1,'手机','phone',NULL),($2,'批次','batch',NULL)",[phone,batch]);
    await client.query(`INSERT INTO tasks(id,title,status,payload,result) VALUES
      ($1,'手机','completed',$4,$6),($2,'批次','completed',$5,$7),($3,'排队','queued',$4,'{}')`,
      [phoneTask,batchTask,queued,{workflow_id:phone},{workflow_id:batch},
        {script:{run_id:'phone-run',stdout:'{"status":"deferred","source_revision":"historical"}'}},
        {script:{run_id:'batch-run',stdout:'{"status":"queued"}'}}]);
    await client.query(`INSERT INTO task_runs(id,run_id,task_id,started_at,ended_at,status,result) VALUES
      ($1,'phone-run',$3,now()-interval '1 hour',now(),'success','{"exit_code":0}'),
      ($2,'batch-run',$4,now()-interval '1 hour',now(),'success','{"exit_code":0}')`,[randomUUID(),randomUUID(),phoneTask,batchTask]);
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms) VALUES
      ($1,'phone-run',$4,now()-interval '1 hour',now(),'pass',3600000),
      ($2,'future',$4,now()+interval '1 hour',NULL,'running',NULL),
      ($3,'old',$4,now()-interval '8 days',now()-interval '8 days' +interval '1 second','fail',1000)`,[randomUUID(),randomUUID(),randomUUID(),phone]);
    const rows=buildDirectoryRows(await loadDirectorySource(client));
    const p=rows.find(r=>r.id===phone).workflowObservation,b=rows.find(r=>r.id===batch).workflowObservation;
    expect(p.stats).toMatchObject({runs7:1,success7:0,deferred7:1,queued:1,success_rate:null});
    expect(p.recentRuns.find(r=>r.run_id==='phone-run')).toMatchObject({ledger:'task_runs',status:'deferred',source_revision:'historical',workflow_version:'未知'});
    expect(p.recentRuns.some(r=>r.run_id==='future')).toBe(false);
    expect(b.stats).toMatchObject({runs7:1,dispatch7:1,success7:0,completed_task_rate:1});
    // 不可变定义绑定优先于当前登记版本和任务末次回执；两张运行账都读取真实历史版本。
    const frozen=randomUUID(),commit='a'.repeat(40);
    await client.query('INSERT INTO workflow_definition_versions(id,workflow_id,payload,source_commit) VALUES($1,$2,$3,$4)',
      [frozen,phone,{workflow_id:phone,contract:{version:'0.1.0'}},commit]);
    await client.query("INSERT INTO run_definition_bindings VALUES('phone-run',$1,$2),('old',$1,$2)",[phone,frozen]);
    await client.query('ALTER TABLE workflows ADD COLUMN version text');
    await client.query("UPDATE workflows SET version='9.9.9' WHERE id=$1",[phone]);
    const bound=buildDirectoryRows(await loadDirectorySource(client)).find(r=>r.id===phone).workflowObservation;
    expect(bound.version).toBe('9.9.9');
    expect(bound.recentRuns.find(r=>r.run_id==='phone-run')).toMatchObject({workflow_version:'0.1.0',source_revision:'historical',definition_source_revision:commit,definition_version_id:frozen,status:'deferred'});
    expect(bound.recentRuns.find(r=>r.run_id==='old')).toMatchObject({workflow_version:'0.1.0',source_revision:'未知',definition_source_revision:commit,definition_version_id:frozen,ledger:'runs'});
    // 任务payload后续被清空，既有Run真实归属仍足以找回原任务与最终业务结果。
    await client.query("UPDATE tasks SET payload='{}' WHERE id=$1",[phoneTask]);
    await client.query("UPDATE task_runs SET workflow_id=$1 WHERE task_id=$2",[phone,phoneTask]);
    const persistedSource=await loadDirectorySource(client);
    expect(persistedSource.task_records.some(t=>t.id===phoneTask&&t.workflow_id===phone)).toBe(true);
    const persisted=buildDirectoryRows(persistedSource).find(r=>r.id===phone).workflowObservation;
    expect(persisted.recentTasks.some(t=>t.id===phoneTask)).toBe(true);
    expect(persisted.stats).toMatchObject({attempted_tasks7:1,completed_tasks7:0,completed_task_rate:0,deferred7:1});
  });
  it('真PG目录管道连接真实任务及Run页；正文严格读回、重跑保留人工正文与页身份',async()=>{
    const f=runtimeFixture(),workflow=randomUUID(),task=randomUUID(),run=randomUUID(),page=randomUUID(),taskPage=randomUUID(),runPage=randomUUID();
    const config={...f.config,value_stream_bindings:[]};
    await client.query('CREATE TABLE working_memory(key text PRIMARY KEY,value_json jsonb,updated_at timestamptz)');
    await client.query("INSERT INTO workflows VALUES($1,'手机实跑','single-phone-account-patrol',NULL)",[workflow]);
    await client.query("INSERT INTO tasks(id,title,status,payload,result,notion_id) VALUES($1,'真实手机','completed',$2,$3,$4)",
      [task,{workflow_id:workflow},{script:{run_id:'actual-run',stdout:'{"status":"completed","source_revision":"observed-revision"}'}},taskPage]);
    await client.query("INSERT INTO task_runs(id,run_id,task_id,started_at,ended_at,status,notion_id) VALUES($1,'actual-run',$2,now()-interval '1 hour',now(),'success',$3)",[run,task,runPage]);
    await client.query("INSERT INTO projection_targets(target,enabled,config) VALUES('notion-directory',true,$1)",[config]);
    await client.query(`INSERT INTO notion_projection_map(notion_db_id,brain_table,status,direction,face,title) VALUES
      ($1,'task_runs','active','push','mirror','Runs'),($2,'tasks','active','both','inlet','Tasks')`,[fixtureEntityId(998),fixtureEntityId(997)]);
    await client.query("INSERT INTO projection_links(target,entity_type,entity_id,external_id) VALUES('notion-directory','workflows',$1,$2)",[workflow,page]);
    f.pages.set(page,{id:page,parent:{database_id:f.dbs.workflows},properties:{'Brain ID':{rich_text:[{text:{content:workflow}}]}}});
    const human={id:randomUUID(),type:'paragraph',paragraph:{rich_text:[{text:{content:'人工备注不能覆盖'}}]}};f.blocks.set(page,[human]);
    const pool={connect:async()=>({query:client.query.bind(client),release(){}})};
    const first=await runDirectoryProjection(pool,{token:'test',notionReq:f.notionReq,force:true,bodies:null});
    expect(first.failed).toBe(0);expect(first.workflow_body).toMatchObject({rewritten:1,failed:0});
    expect(f.pages.get(page).properties['代码运行'].relation).toEqual([{id:runPage}]);
    expect(f.pages.get(page).properties['关联任务'].relation).toEqual([{id:taskPage}]);
    expect((await client.query('SELECT workflow_id FROM task_runs WHERE id=$1',[run])).rows[0].workflow_id).toBe(workflow);
    const machine=f.blocks.get(page).find(b=>b.type==='toggle');
    expect(JSON.stringify(f.blocks.get(machine.id))).toContain(runPage.replaceAll('-',''));
    const second=await runDirectoryProjection(pool,{token:'test',notionReq:f.notionReq,force:true,bodies:null});
    expect(second.failed).toBe(0);expect(second.workflow_body).toMatchObject({failed:0});
    expect(f.blocks.get(page).filter(b=>b.type==='toggle')).toHaveLength(1);expect(f.blocks.get(page)[0]).toEqual(human);
    expect((await client.query("SELECT external_id FROM projection_links WHERE entity_type='workflows' AND entity_id=$1",[workflow])).rows).toEqual([{external_id:page}]);
  });
  it('目录源载入 Activity 的 8 格状态与用料，供 Notion 卡片列使用', async () => {
    const activity=fixtureEntityId(860),item=fixtureEntityId(861),workflow=fixtureEntityId(862);
    await client.query('ALTER TABLE activities ADD COLUMN current_definition_version_id uuid, ADD COLUMN capability_key text, ADD COLUMN activity_key text');
    await client.query("INSERT INTO activities(id,name,workflow_id,capability_key,activity_key) VALUES($1,'采集',$2,'cap','act')",[activity,workflow]);
    await client.query("INSERT INTO activity_cells VALUES($1,'promise','green',NULL),($1,'readback.net','red','readback')",[activity]);
    await client.query("INSERT INTO warehouse_items VALUES($1,'设备锁')",[item]);
    await client.query("INSERT INTO activity_uses VALUES($1,$2,'uses')",[activity,item]);
    const source=await loadDirectorySource(client);
    expect(source.cells).toEqual([{step_id:activity,cell_key:'promise',cell_status:'green',parent_cell_key:null},{step_id:activity,cell_key:'readback.net',cell_status:'red',parent_cell_key:'readback'}]);
    expect(source.uses).toEqual([{activity_id:activity,item_name:'设备锁',role:'uses'}]);
  });
  it('目录源带出每个 Activity 的生产版本号与是否收敛过；已有目录页但失去引用的 Activity 仍在目录源里，列不冻结（任务 1b3c0000）', async () => {
    const a1=fixtureEntityId(880),a2=fixtureEntityId(881),orphan=fixtureEntityId(882),v1=fixtureEntityId(883),v2=fixtureEntityId(884),wf=fixtureEntityId(885);
    await client.query('ALTER TABLE activities ADD COLUMN current_definition_version_id uuid, ADD COLUMN capability_key text, ADD COLUMN activity_key text');
    await client.query("INSERT INTO activities(id,name,workflow_id,capability_key,activity_key) VALUES($1,'甲',$4,'cap','a1'),($2,'乙',$4,'cap','a2'),($3,'孤儿',NULL,NULL,NULL)",[a1,a2,orphan,wf]);
    await client.query("INSERT INTO activity_versions VALUES($1,$3,2),($2,$4,4)",[v1,v2,a1,a2]);
    await client.query("INSERT INTO activity_release_state VALUES($1,$3),($2,$4)",[a1,a2,v1,v2]);
    await client.query("INSERT INTO activity_release_events(activity_id,kind,to_version_id,gate) VALUES($1,'initial',$2,'{\"converged\":false}'),($3,'promote',$4,'{\"converged\":true}')",[a1,v1,a2,v2]);
    await client.query("INSERT INTO projection_links(target,entity_type,entity_id,external_id) VALUES('notion-directory','activities',$1,'page-orphan')",[orphan]);
    const source=await loadDirectorySource(client);
    const rel=Object.fromEntries(source.releases.map(r=>[r.activity_id,r]));
    expect(rel[a1]).toMatchObject({version_no:2,ever_converged:false});
    expect(rel[a2]).toMatchObject({version_no:4,ever_converged:true});
    expect(source.activities.map(a=>a.id)).toContain(orphan);
    const rows=buildDirectoryRows(source).filter(r=>r.layer==='activities');
    const t=id=>rows.find(r=>r.id===id).properties;
    expect(t(a1)['生产版本'].rich_text[0].text.content).toBe('v2 · 冷启动（未收敛过）');
    expect(t(a2)['生产版本'].rich_text[0].text.content).toBe('v4 · 收敛过');
    expect(t(orphan)['裁判结论'].rich_text[0].text.content).toBe('未裁判');
  });
  it('目录源每个 Activity 只带最新一条裁判，Activity 行写出「裁判结论」（任务 f6ad056e）', async () => {
    const activity=fixtureEntityId(870),workflow=fixtureEntityId(871);
    await client.query('ALTER TABLE activities ADD COLUMN current_definition_version_id uuid, ADD COLUMN capability_key text, ADD COLUMN activity_key text');
    await client.query("INSERT INTO activities(id,name,workflow_id,capability_key,activity_key) VALUES($1,'判定',$2,'cap','judge')",[activity,workflow]);
    await client.query(`INSERT INTO activity_judgments(activity_id,verdict,consecutive_green,required_green,judged_at) VALUES
      ($1,'diverged',0,3,'2026-10-09T00:00:00Z'),($1,'converging',2,3,'2026-10-10T00:00:00Z')`,[activity]);
    const source=await loadDirectorySource(client);
    expect(source.judgments).toHaveLength(1);
    expect(source.judgments[0]).toMatchObject({activity_id:activity,verdict:'converging',consecutive_green:2,required_green:3});
    const row=buildDirectoryRows(source).find(r=>r.id===activity);
    expect(row.properties['裁判结论'].rich_text[0].text.content).toBe('收敛中 · 连续绿 2/3');
  });
  it('真PG精确current Activity/Step登记读取声明；历史、错step、注册漂移拒映射，未登记仅父gap', async () => {
    const activity=fixtureEntityId(850),step=fixtureEntityId(851),version=fixtureEntityId(852),history=fixtureEntityId(853),workflow=fixtureEntityId(854);
    await client.query('ALTER TABLE activities ADD COLUMN current_definition_version_id uuid');
    await client.query('ALTER TABLE steps ADD COLUMN source_sha256 text, ADD COLUMN mode text, ADD COLUMN readback jsonb');
    const readback={type:'metric',expect:{op:'==',value:1}},sha='b'.repeat(64);
    await client.query("INSERT INTO activities VALUES($1,'共享',$2,$3)",[activity,workflow,version]);
    await client.query("INSERT INTO workflow_activity_refs VALUES($1,$2,'read',1,true)",[workflow,activity]);
    await client.query("INSERT INTO steps VALUES($1,'cap.stage.read',$2,true,1,$3,'checkpoint',$4)",[step,activity,sha,readback]);
    const declared={key:'read',reads:['Device.serial'],writes:['Device.ready'],check:'设备应已就绪',implementation:{status:'implemented',ref:'runner.sh read'},
      dod:{mode:'checkpoint',readback:{type:'metric',expect:{op:'==',value:1}}}};
    const entry={step_id:step,locator:{activity_id:activity,step_key:'read'},contract:declared,
      registration:{id:step,key:'cap.stage.read',step_order:1,mode:'checkpoint',readback,source_sha256:sha}};
    const payload={activity_id:activity,contract:{},steps:[entry,{step_id:null,locator:{activity_id:activity,step_key:'unregistered'},contract:{key:'unregistered'},registration:null}],
      implementation_bindings:[{scope:'activity',status:'verified'},{scope:'step',step_key:'read',kind:'raw',status:'unresolved'}]};
    await client.query('INSERT INTO activity_definition_versions(id,activity_id,payload) VALUES($1,$2,$3),($4,$2,$5)',
      [version,activity,payload,history,{...payload,steps:[{...entry,contract:{...declared,implementation:'历史实现'}}]}]);
    const rows=buildDirectoryRows(await loadDirectorySource(client)),row=rows.find(r=>r.id===step);
    const txt=(r,k)=>r.properties[k].rich_text.map(x=>x.text.content).join('');
    expect(txt(row,'输入')).toBe('Device.serial');
    expect(txt(row,'还缺什么')).toContain('实现未核验');expect(row.definitionVersion.id).toBe(version);
    expect(txt(rows.find(r=>r.id===activity),'还缺什么')).toContain('Step 登记对不上：unregistered');
    expect(rows.filter(r=>r.layer==='steps')).toHaveLength(1);
    const page=fixtureEntityId(855),dbId=fixtureEntityId(856);let properties;
    const notionReq=async(_token,path,method,body)=>{
      if(path.endsWith('/query'))return{results:[],has_more:false};
      if(path==='/pages'||method==='PATCH')properties=structuredClone(body.properties);
      return{id:page,parent:{database_id:dbId},properties:structuredClone(properties)};
    };
    await projectDirectoryPage(client,{token:'test',dbId,row,properties:row.properties,notionReq});
    expect((await client.query('SELECT external_id FROM projection_links WHERE entity_id=$1',[step])).rows).toEqual([{external_id:page}]);
    await client.query('UPDATE steps SET source_sha256=$2 WHERE id=$1',[step,'c'.repeat(64)]);
    const stale=buildDirectoryRows(await loadDirectorySource(client));
    expect(txt(stale.find(r=>r.id===step),'还缺什么')).toContain('实现没登记');
    expect(txt(stale.find(r=>r.id===activity),'还缺什么')).toContain('Step 登记对不上：read');
    await client.query('UPDATE steps SET source_sha256=$2 WHERE id=$1',[step,sha]);
    for(const change of [{...payload,steps:[{...entry,step_id:fixtureEntityId(999)}]}, {...payload,activity_id:fixtureEntityId(999)}]) {
      await client.query('UPDATE activity_definition_versions SET payload=$2 WHERE id=$1',[version,change]);
      expect(txt(buildDirectoryRows(await loadDirectorySource(client)).find(r=>r.id===step),'还缺什么')).toContain('实现没登记');
    }
  });
  it('单SQL只读当前复合身份版本与 runs 7 天统计并写读回落receipt；较新历史/错对象不能冒充当前', async () => {
    const current=fixtureEntityId(801),historical=fixtureEntityId(802),wrong=fixtureEntityId(803);
    const workflows=[fixtureEntityId(811),fixtureEntityId(812)];
    await client.query('ALTER TABLE workflows ADD COLUMN current_definition_version_id uuid');
    await client.query("INSERT INTO workflows VALUES($1,'关键词','keyword',NULL,$3),($2,'错指针','wrong',NULL,$4)",[...workflows,current,wrong]);
    const insertVersion=async(id,workflowId,time)=>client.query('INSERT INTO workflow_definition_versions VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id,workflowId,{workflow_id:workflowId,contract:{}},'perfectuser21/zenithjoy-workspace','product-map/contracts/keyword_acquisition.yaml','a'.repeat(40),time]);
    await insertVersion(current,workflows[0],'2026-10-01');
    await insertVersion(historical,workflows[0],'2026-10-02');
    await insertVersion(wrong,workflows[0],'2026-10-03');
    await client.query(`INSERT INTO runs(id,run_id,workflow_id,started_at,ended_at,outcome,duration_ms)
      SELECT gen_random_uuid(),'real-'||n,$1,now()-interval '1 hour',now()-interval '1 hour'+interval '12.345 seconds',
        CASE WHEN n<=134 THEN 'pass' ELSE 'fail' END,12345 FROM generate_series(1,137) n`,[workflows[0]]);
    let queries=0;
    const source=await loadDirectorySource({query:async(...args)=>{queries++;return client.query(...args);}});
    expect(queries).toBe(1);
    const rows=buildDirectoryRows(source),row=rows.find(r=>r.id===workflows[0]);
    expect(row.definitionVersion.id).toBe(current);
    expect(rows.find(r=>r.id===workflows[1]).definitionVersion).toBeNull();
    expect(row.properties['7天次数']).toEqual({number:137});
    expect(row.properties['7天成功率']).toEqual({number:134/137});
    expect(row.properties['平均时长']).toEqual({rich_text:[{text:{content:'12.3 秒'}}]});
    expect(row.properties['运行情况']).toEqual({select:{name:'在跑'}});
    const page=fixtureEntityId(820),dbId=fixtureEntityId(821);let properties;
    const notionReq=async(_token,path,method,body)=>{
      if(path.endsWith('/query'))return{results:[],has_more:false};
      if(path==='/pages'||method==='PATCH')properties=structuredClone(body.properties);
      return{id:page,parent:{database_id:dbId},properties:structuredClone(properties)};
    };
    await projectDirectoryPage(client,{token:'test',dbId,row,properties:row.properties,notionReq});
    expect(properties['7天次数']).toEqual({number:137});
    expect((await client.query("SELECT entity_id,external_id FROM projection_links WHERE target='notion-directory'")).rows)
      .toEqual([{entity_id:workflows[0],external_id:page}]);
  });
  it('真运行落PG成功receipt；正文同步出错只记在结果里，不算目录失败', async () => {
    const f = runtimeFixture();
    const config = { ...f.config, value_stream_bindings: [] };
    await client.query('CREATE TABLE working_memory(key text PRIMARY KEY,value_json jsonb,updated_at timestamptz)');
    await client.query('INSERT INTO areas VALUES($1,$2,$3)', [fixtureEntityId(21), '组织', fixtureEntityId(41)]);
    await client.query("INSERT INTO projection_targets(target,enabled,config) VALUES('notion-directory',true,$1)", [config]);
    const pool = { connect: async () => ({ query: client.query.bind(client), release() {} }) };
    const result = await runDirectoryProjection(pool, { token: 'test', notionReq: f.notionReq, force: true, bodies: async () => { throw new Error('正文失败'); } });
    const receipts = (await client.query("SELECT entity_id,external_id FROM projection_links WHERE target='notion-directory'")).rows;
    const target = (await client.query("SELECT last_success_at,last_error FROM projection_targets WHERE target='notion-directory'")).rows[0];
    expect(result).toMatchObject({ failed: 0, synced: 1, body: { error: '正文失败' } });
    expect(receipts).toEqual([{ entity_id: fixtureEntityId(21), external_id: fixtureEntityId(41) }]);
    expect(target.last_success_at).not.toBeNull();
    expect(target.last_error).toBeNull();
  });
  it('真SQL反序persist同一共享refs后页面不重PATCH，成功receipt hash保持', async () => {
    const w1=fixtureEntityId(701),w2=fixtureEntityId(702),activity=fixtureEntityId(703),page=fixtureEntityId(704),dbId=fixtureEntityId(705);
    await client.query("INSERT INTO workflows VALUES($1,'A','a',NULL),($2,'B','b',NULL)", [w1,w2]);
    await client.query("INSERT INTO activities VALUES($1,'共享',$2)", [activity,w1]);
    const persist = async ids => {
      await client.query('DELETE FROM workflow_activity_refs');
      for (const id of ids) await client.query("INSERT INTO workflow_activity_refs VALUES($1,$2,'same',1,true)", [id,activity]);
    };
    let props, writes=0;
    const notionReq = async (_token,path,method,body) => {
      if (path.endsWith('/query')) return { results: [], has_more: false };
      if (path === '/pages' || method === 'PATCH') { writes++; props=structuredClone(body.properties); }
      return { id: page, parent: { database_id: dbId }, properties: structuredClone(props) };
    };
    await persist([w2,w1]);
    const firstSource=await loadDirectorySource(client);
    expect(firstSource.refs.map(r=>r.workflow_id)).toEqual([w2,w1]);
    const first=buildDirectoryRows(firstSource).find(r=>r.id===activity);
    await projectDirectoryPage(client,{token:'test',dbId,row:first,properties:first.properties,notionReq});
    const receipt=(await client.query('SELECT entity_id,external_id,content_hash FROM projection_links')).rows;
    expect(receipt).toHaveLength(1);expect(writes).toBe(1);
    await persist([w1,w2]);
    const secondSource=await loadDirectorySource(client);
    expect(secondSource.refs.map(r=>r.workflow_id)).toEqual([w1,w2]);
    const second=buildDirectoryRows(secondSource).find(r=>r.id===activity);
    await projectDirectoryPage(client,{token:'test',dbId,row:second,properties:second.properties,notionReq});
    expect(writes).toBe(1);
    expect(second.properties).toEqual(first.properties);
    expect((await client.query('SELECT entity_id,external_id,content_hash FROM projection_links')).rows).toEqual(receipt);
  });
  it('26关系完整分页才写真receipt；坏分页不刷新上次成功hash',async()=>{
    const id=randomUUID(),page=randomUUID(),dbId=randomUUID(),propertyId='relation';
    const relations=Array.from({length:26},()=>({id:randomUUID()}));let current=[],invalid=false;
    const notionReq=async(_t,path,method,body)=>{
      if(path.endsWith('/query'))return{results:[],has_more:false};
      if(path.includes('/properties/')){
        const last=path.includes('start_cursor=next');
        return{object:'list',type:'property_item',property_item:{id:propertyId,type:'relation'},
          results:(last?current.slice(25):current.slice(0,25)).map(relation=>({object:'property_item',id:propertyId,type:'relation',relation})),
          has_more:invalid?undefined:!last,next_cursor:last?null:'next'};
      }
      if(method==='PATCH'||path==='/pages')current=structuredClone(body.properties.Activities.relation);
      return{id:page,parent:{database_id:dbId},properties:{'Brain ID':{rich_text:[{text:{content:id}}]},
        Activities:{id:propertyId,type:'relation',relation:current.slice(0,25),has_more:current.length>25}}};
    };
    const options={token:'test',dbId,row:{id,table:'workflows',allowCreate:true},notionReq,
      properties:{'Brain ID':{rich_text:[{text:{content:id}}]},Activities:{relation:relations}}};
    await projectDirectoryPage(client,options);
    const first=(await client.query('SELECT content_hash,last_synced_at FROM projection_links')).rows;
    expect(first).toHaveLength(1);invalid=true;
    await expect(projectDirectoryPage(client,options)).rejects.toThrow(/分页/);
    expect((await client.query('SELECT content_hash,last_synced_at FROM projection_links')).rows).toEqual(first);
  });
  it('唯一缺库bootstrap读回后原子登记，重复相同请求不新增库',async()=>{
    const f=runtimeFixture(),parent=fixtureEntityId(600);let created=0,badDiscovery=true;
    const tables={areas:'areas',value_streams:'notion_map_node_pages',activities:'activities',workflows:'workflows',steps:'steps'};
    for(const [layer,table] of Object.entries(tables)){
      await client.query("INSERT INTO notion_projection_map(notion_db_id,brain_table,status) VALUES($1,$2,'active')",[f.dbs[layer],table]);
      f.databases.get(f.dbs[layer]).properties={};
    }
    await client.query("INSERT INTO notion_projection_map(notion_db_id,brain_table,status,direction) VALUES('unmapped:capabilities','capabilities','archived','none')");
    const notionReq=async(token,path,method,body)=>{
      if(path.startsWith(`/blocks/${parent}/children`))return{results:created?[{id:f.dbs.capabilities,type:'child_database',child_database:{title:'Capabilities'}}]:[],...(badDiscovery?{}:{has_more:false})};
      if(path==='/databases'){
        created++;f.databases.set(f.dbs.capabilities,{id:f.dbs.capabilities,parent:body.parent,description:body.description,properties:body.properties});
        return{id:f.dbs.capabilities};
      }
      return f.notionReq(token,path,method,body);
    };
    const pool={connect:async()=>({query:client.query.bind(client),release(){}})};
    const input={dbs:{...f.dbs,capabilities:null},parent_page_id:parent};
    await expect(configureDirectoryProjection(pool,input,{token:'test',notionReq})).rejects.toThrow(/分页/);
    expect(created).toBe(0);expect((await client.query('SELECT * FROM projection_targets')).rows).toHaveLength(0);
    badDiscovery=false;
    await configureDirectoryProjection(pool,input,{token:'test',notionReq});
    await configureDirectoryProjection(pool,input,{token:'test',notionReq});
    expect(created).toBe(1);
    expect((await client.query("SELECT * FROM notion_projection_map WHERE brain_table='capabilities' AND status='active'")).rows).toHaveLength(1);
    expect((await client.query("SELECT config FROM projection_targets WHERE target='notion-directory'")).rows[0].config.dbs.capabilities).toBe(f.dbs.capabilities);
  });
  it('认领旧writer链接只新增目录收据，不改其hash/标题',async()=>{
    const id=randomUUID(),page=randomUUID(),dbId=randomUUID();
    await client.query("INSERT INTO projection_links(target,entity_type,entity_id,external_id,content_hash) VALUES('notion','steps',$1,$2,'legacy-hash')",[id,page]);
    let props={'步骤':{title:[{text:{content:'KR · 人工保留'}}]}};
    const notionReq=async(_t,_p,method,body)=>{if(method==='PATCH')Object.assign(props,body.properties);return{id:page,parent:{database_id:dbId},properties:structuredClone(props)};};
    const row={id,table:'steps',allowCreate:true,createProperties:{'步骤':{title:[{text:{content:'新标题'}}]}}};
    await projectDirectoryPage(client,{token:'test',dbId,row,properties:{'Brain ID':{rich_text:[{text:{content:id}}]}},notionReq});
    expect(props['步骤'].title[0].text.content).toBe('KR · 人工保留');
    expect((await client.query("SELECT content_hash FROM projection_links WHERE target='notion'")).rows[0].content_hash).toBe('legacy-hash');
    expect((await client.query("SELECT * FROM projection_links WHERE target='notion-directory'")).rows).toHaveLength(1);
  });
  it('单快照读取真实refs，两流程共享同活动和step，旧行无current版本列也能读取', async () => {
    const w1=randomUUID(),w2=randomUUID(),a=randomUUID(),s=randomUUID();
    await client.query(`INSERT INTO workflows VALUES($1,'A','a',NULL),($2,'B','b',NULL);
      `,[w1,w2]);
    await client.query('INSERT INTO activities VALUES($1,\'共享\',$2)',[a,w1]);
    await client.query('INSERT INTO steps VALUES($1,\'one\',$2,true,1)',[s,a]);
    await client.query('INSERT INTO workflow_activity_refs VALUES($1,$3,\'first\',1,true),($2,$3,\'second\',2,true)',[w1,w2,a]);
    const rows=buildDirectoryRows(await loadDirectorySource(client));
    expect(rows.find(r=>r.id===a).relations['所属流程'].map(x=>x.id).sort()).toEqual([w1,w2].sort());
    expect(rows.find(r=>r.id===s).relations['所属Activity'].map(x=>x.id)).toEqual([a]);
    expect((await client.query('SELECT count(*)::int AS n FROM activities')).rows[0].n).toBe(1);
  });
  it('读回失败不写真实成功receipt；第二次成功认领同页且不重建', async () => {
    const id=randomUUID(),page=randomUUID(),dbId=randomUUID(); let broken=true,created=0,props;
    const notionReq=async (_t,path,method,body)=>{
      if(path.endsWith('/query'))return {results:props?[{id:page,parent:{database_id:dbId},properties:props}]:[],has_more:false};
      if(path==='/pages'){created++;props=body.properties;return{id:page};}
      if(method==='PATCH')props=body.properties;
      return {id:page,parent:{database_id:dbId},properties:broken?{...props,Activities:{relation:[]}}:props};
    };
    const row={id,table:'workflows',allowCreate:true};
    const properties={'Brain ID':{rich_text:[{text:{content:id}}]},Activities:{relation:[{id:randomUUID()}]}};
    await expect(projectDirectoryPage(client,{token:'test',dbId,row,properties,notionReq})).rejects.toThrow(/读回/);
    expect((await client.query('SELECT * FROM projection_links')).rows).toHaveLength(0);
    broken=false; await projectDirectoryPage(client,{token:'test',dbId,row,properties,notionReq});
    const links=(await client.query('SELECT * FROM projection_links')).rows;
    expect(links).toHaveLength(1);expect(links[0].external_id).toBe(page);expect(created).toBe(1);
  });
});
