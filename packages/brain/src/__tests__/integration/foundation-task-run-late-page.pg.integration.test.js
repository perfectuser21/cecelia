import {afterAll,beforeAll,beforeEach,expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {privateFixtureDatabase} from '../fixtures/private-fixture-db.js';
import {pushRegisteredRows} from '../../lib/notion-projection-engine.js';
import {foundationTaskRunPageId,NOTION_TASKS_DB} from '../../notion-push-sync.js';

let fixture,db,select;
beforeAll(async()=>{
 fixture=await privateFixtureDatabase('runrelation',async client=>{
  await client.query(`CREATE TABLE task_runs (id text PRIMARY KEY,status text,updated_at timestamptz,notion_id text,notion_digest text,notion_synced_at timestamptz,task_id text,run_id text,workflow_id text,context jsonb,started_at timestamptz);
   CREATE TABLE tasks (id text PRIMARY KEY,title text,notion_id text,tenant_id text,payload jsonb,result jsonb,updated_at timestamptz,notion_synced_at timestamptz);
   CREATE TABLE run_definition_bindings (run_id text,workflow_id text,workflow_definition_version_id text);
   CREATE TABLE workflow_definition_versions (id text,workflow_id text,payload jsonb,source_commit text);
   CREATE TABLE projection_links (target text,entity_type text,entity_id text,external_id text)`);
 });
 db=fixture.createPool(4);
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 select=source.match(/`(SELECT r\.\*, (?:r\.updated_at::text AS snapshot_updated_at, )?t\.title AS task_title,[\s\S]*?FROM task_runs r[\s\S]*?LIMIT 100)`/)[1];
});
afterAll(async()=>{await fixture?.close();});
beforeEach(async()=>{await db.query('TRUNCATE task_runs,tasks,run_definition_bindings,workflow_definition_versions,projection_links');});

it('Notion 原任务仅保存在载荷时，真实运行快照关联原任务页',async()=>{
 const page='11111111-1111-4111-8111-111111111111';
 const payload={source:'notion_foundation',commander_protocol:'commander-foundation-v1',workflow_key:'flow',tenant_id:'tenant',notion_page_id:page,foundation_request:{source_id:'foundation:notion:'+page}};
 await db.query("INSERT INTO tasks VALUES ('task','测试',NULL,'tenant',$1,'{}','2024-01-01','2024-01-01')",[payload]);
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-02','run-page','old-digest','2024-01-01','task','run',NULL,$1,'2024-01-01')",[{source:'commander-foundation',workflow_key:'flow'}]);
 const row=(await db.query(select)).rows[0];expect(row.task_page_id).toBeNull();
 expect(foundationTaskRunPageId(row,NOTION_TASKS_DB)).toBe(page);
});

it('运行页已同步后任务页才出现，下一轮必须重新投影并看到真实关联',async()=>{
 await db.query("INSERT INTO tasks VALUES ('task','测试',NULL,'tenant','{}','{}','2024-01-01','2024-01-01')");
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-01','run-page',NULL,'2024-01-01','task','run',NULL,'{}','2024-01-01')");
 await db.query("UPDATE tasks SET notion_id='task-page',updated_at='2024-01-02',notion_synced_at='2024-01-02' WHERE id='task'");
 const rows=(await db.query(select)).rows;
 expect(rows).toHaveLength(1);expect(rows[0].task_page_id).toBe('task-page');
});
it('原任务页失效被清除后，运行页必须重新投影以清除旧关联',async()=>{
 await db.query("INSERT INTO tasks VALUES ('task','测试','old-page','tenant','{}','{}','2024-01-01','2024-01-01')");
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-01','run-page',NULL,'2024-01-01','task','run',NULL,'{}','2024-01-01')");
 await db.query("UPDATE tasks SET notion_id=NULL,updated_at='2024-01-02' WHERE id='task'");
 const rows=(await db.query(select)).rows;expect(rows).toHaveLength(1);expect(rows[0].task_page_id).toBeNull();
});

it('投影请求进行中任务页变化，旧快照不得标为已同步',async()=>{
 await db.query("INSERT INTO tasks VALUES ('task','测试','old-page','tenant','{}','{}','2024-01-01','2024-01-01')");
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-02','run-page','old-digest','2024-01-01','task','run',NULL,'{}','2024-01-01')");
 const rows=(await db.query(select)).rows;
 await pushRegisteredRows(db,'fixture',{table:'task_runs',dbId:'fixture',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>({task:r.task_page_id}),notionReq:async()=>{await db.query("UPDATE tasks SET notion_id='new-page',updated_at=NOW(),notion_synced_at=NOW() WHERE id='task'");return {id:'run-page'};}});
 const saved=(await db.query("SELECT notion_synced_at FROM task_runs WHERE id='run'")).rows[0];
 expect(saved.notion_synced_at).toBeNull();
 expect((await db.query(select)).rows[0].task_page_id).toBe('new-page');
});

it('任务页事务尚未提交时，投影等待事务后重新核对身份',async()=>{
 await db.query("INSERT INTO tasks VALUES ('task','测试','old-page','tenant','{}','{}','2024-01-01','2024-01-01')");
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-02','run-page','old-digest','2024-01-01','task','run',NULL,'{}','2024-01-01')");
 const rows=(await db.query(select)).rows,writer=await db.connect();let running;
 try{
  await writer.query('BEGIN');
  const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await writer.query("UPDATE tasks SET notion_id='new-page',updated_at=NOW(),notion_synced_at=NOW() WHERE id='task'");
  let submitted;const ready=new Promise(resolve=>{submitted=resolve;});
  running=pushRegisteredRows(db,'fixture',{table:'task_runs',dbId:'fixture',rows,snapshotGuard:true,snapshotTaskRelation:true,
   buildProps:r=>({task:r.task_page_id}),notionReq:async()=>{submitted();return{id:'run-page'};}});
  await ready;
  let blocked=false;
  for(let i=0;i<100&&!blocked;i++){
   blocked=(await db.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).rows[0].blocked;
   if(!blocked)await new Promise(resolve=>setTimeout(resolve,10));
  }
  expect(blocked).toBe(true);
  await writer.query('COMMIT');await running;
  expect((await db.query("SELECT notion_synced_at FROM task_runs WHERE id='run'")).rows[0].notion_synced_at).toBeNull();
  expect((await db.query(select)).rows[0].task_page_id).toBe('new-page');
 }finally{await writer.query('ROLLBACK').catch(()=>{});if(running)await running;writer.release();}
});

it('同一运行并发投影时只允许一个请求创建页面',async()=>{
 await db.query("INSERT INTO tasks VALUES ('task','测试','task-page','tenant','{}','{}','2024-01-01','2024-01-01')");
 await db.query("INSERT INTO task_runs VALUES ('run','success','2024-01-02',NULL,NULL,NULL,'task','run',NULL,'{}','2024-01-01')");
 const rows=(await db.query(select)).rows;let submitted,release,count=0;
 const ready=new Promise(resolve=>{submitted=resolve;}),hold=new Promise(resolve=>{release=resolve;});
 const options={table:'task_runs',dbId:'fixture',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>({task:r.task_page_id}),notionReq:async()=>{count++;submitted();await hold;return {id:'run-page'};}};
 const first=pushRegisteredRows(db,'fixture',options);
 try{await ready;await pushRegisteredRows(db,'fixture',options);expect(count).toBe(1);}
 finally{release();await first;}
 expect((await db.query("SELECT notion_id FROM task_runs WHERE id='run'")).rows[0].notion_id).toBe('run-page');
});
