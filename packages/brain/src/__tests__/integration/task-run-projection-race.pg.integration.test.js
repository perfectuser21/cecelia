import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { propsDigest, pushRegisteredRows } from '../../lib/notion-projection-engine.js';
import { taskRunProjectionPageId } from '../../lib/notion-agent-api-selection.js';
import { buildTaskRunNotionProperties } from '../../notion-push-sync.js';
import { saveTaskNotionPage, saveProjectedTaskNotionPage, clearTaskNotionPage } from '../../lib/task-run.js';
vi.mock('../../notion-capture-ingest.js',()=>({notionRequest:vi.fn(async()=>({id:'inbox-page'})),getNotionInboxConfig:()=>({token:'fake',dbId:'inbox-db'})}));
import { pushProductToNotionInbox } from '../../notion-inbox-push.js';
import { syncNotionEntity } from '../../projection/notion.js';
let admin, pool, schema;
const v1='2020-01-01 00:00:00.123456+00', v2='2020-01-01 00:00:00.123457+00';
beforeAll(async()=>{
 let {DB_HOST,DB_PORT,DB_NAME,DB_USER,DB_PASSWORD}=process.env;
 // 夜间全量跑道的主库是 cecelia_test，专用 scratch 地址由该步骤单独提供。
 if (process.env.CI==='true' && DB_NAME!=='cecelia_scratch' && process.env.TEST_DB_URL) {
  const url=new URL(process.env.TEST_DB_URL);
  if (!['postgres:','postgresql:'].includes(url.protocol)||url.search||url.hash) throw Error('测试库地址无效');
  DB_HOST=url.hostname;DB_PORT=url.port||'5432';DB_NAME=decodeURIComponent(url.pathname.slice(1));
  DB_USER=decodeURIComponent(url.username);DB_PASSWORD=decodeURIComponent(url.password);
 }
 if (!(['127.0.0.1','localhost'].includes(DB_HOST)||/^\/(?:private\/)?tmp\/projection-pg-[a-zA-Z0-9]+$/.test(DB_HOST||''))||DB_NAME!=='cecelia_scratch'||!/^\d+$/.test(DB_PORT||'')||!DB_USER||!DB_PASSWORD) throw Error('仅允许显式配置的本机 scratch 测试库');
 const config={host:DB_HOST,port:Number(DB_PORT),database:DB_NAME,user:DB_USER,password:DB_PASSWORD,connectionTimeoutMillis:3000};
 admin=new pg.Pool(config);
 if ((await admin.query('SELECT current_database() AS name')).rows[0].name!=='cecelia_scratch') throw Error('测试库身份不符');
 schema=`projection_race_${randomUUID().replaceAll('-','')}`;
 await admin.query(`CREATE SCHEMA ${schema}`);
 pool=new pg.Pool({...config,max:6,options:`-c search_path=${schema} -c statement_timeout=5000`});
 await pool.query(`CREATE TABLE task_runs (id text PRIMARY KEY, status text, updated_at timestamptz NOT NULL, notion_id text, notion_digest text, notion_synced_at timestamptz,
   task_id text, run_id text, workflow_id text, context jsonb, started_at timestamptz);
   CREATE TABLE tasks (id text PRIMARY KEY, title text, notion_id text, tenant_id text, payload jsonb, result jsonb, updated_at timestamptz, notion_synced_at timestamptz, notion_props jsonb, project_id text, okr_initiative_id text, okr_scope_id text);
   CREATE TABLE run_definition_bindings (run_id text, workflow_id text, workflow_definition_version_id text);
   CREATE TABLE workflow_definition_versions (id text, workflow_id text, payload jsonb, source_commit text);
   CREATE TABLE captures (id serial primary key, content text, source text, nature text, ref_task_id text, dedupe_key text unique, notion_page_id text, status text, destination_type text, destination_id text, updated_at timestamptz);
   CREATE TABLE projection_links (target text, entity_type text, entity_id text, external_id text, last_synced_at timestamptz, updated_at timestamptz, UNIQUE(target,entity_type,entity_id));
   CREATE TABLE projection_targets(target text,enabled boolean,config jsonb);
   CREATE TABLE okr_initiatives(id text,project_id text,scope_id text); CREATE TABLE okr_scopes(id text,project_id text)`);
});
afterAll(async()=>{if(pool)await pool.end();if(admin){if(schema)await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}});
beforeEach(async()=>{await pool.query('TRUNCATE task_runs, tasks, run_definition_bindings, workflow_definition_versions, projection_links, projection_targets, captures');});
const snapshot=async()=>(await pool.query('SELECT *,updated_at::text AS snapshot_updated_at FROM task_runs')).rows[0];
const push=(row,notionReq,syncBody=async()=>{})=>pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[row],buildProps:r=>({status:r.status}),notionReq,syncBody,snapshotGuard:true});
it('真实 PG：Inbox 产物留独立幂等锚且不覆盖 Tasks 库页面身份',async()=>{
 await pool.query("INSERT INTO tasks (id,title,notion_id,notion_synced_at) VALUES ('task','task','english-task-page','2021-01-01')");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01')");
 const product={task_id:'task',product_type:'proposal',title:'proposal'};
 const result=await pushProductToNotionInbox(pool,product);
 expect(result.notion_page_id).toBe('inbox-page');
 expect((await pool.query("SELECT notion_id FROM tasks WHERE id='task'")).rows[0].notion_id).toBe('english-task-page');
 expect((await pool.query('SELECT notion_page_id FROM captures')).rows[0].notion_page_id).toBe('inbox-page');
 expect((await pushProductToNotionInbox(pool,product)).reason).toBe('already_pushed');
});
it('真实 PG：Tasks 失效页被清除时其运行关联需重投',async()=>{
 await pool.query("INSERT INTO tasks (id,title,notion_id,notion_props) VALUES ('task','task','old-page','{}')");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01')");
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const sql=source.match(/`(UPDATE tasks SET notion_id=NULL, notion_props = notion_props - 'pushed_status' WHERE id=\$1)`/);
 if(sql)await pool.query(sql[1],['task']);
 else {const {clearTaskNotionPage}=await import('../../lib/task-run.js');await clearTaskNotionPage(pool,'task','old-page');}
 expect((await pool.query("SELECT notion_id FROM tasks WHERE id='task'")).rows[0].notion_id).toBeNull();
 expect((await snapshot()).notion_synced_at).toBeNull();
});
it.each(['foreign','english'])('真实 PG：目录投影 %s 库身份独立且英文页变化唤醒运行',async target=>{
 const english='d5bc40c2-ba63-82ef-965a-8153b7ad81a0';
 const taskDbId=target==='english'?english:'11111111-1111-1111-1111-111111111111';
 await pool.query('INSERT INTO projection_targets VALUES ($1,true,$2)', ['notion',JSON.stringify({task_db_id:taskDbId,project_db_id:'project-db'})]);
 await pool.query("INSERT INTO tasks (id,title,notion_id,notion_synced_at) VALUES ('task','task','english-task-page','2021-01-01')");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01')");
 const old=process.env.NOTION_API_KEY;process.env.NOTION_API_KEY='fake';
 try{await syncNotionEntity(pool,{target:'notion',entity_type:'tasks',entity_id:'task'});}finally{if(old===undefined)delete process.env.NOTION_API_KEY;else process.env.NOTION_API_KEY=old;}
 const task=(await pool.query("SELECT notion_id FROM tasks WHERE id='task'")).rows[0];
 const run=await snapshot();const link=(await pool.query('SELECT external_id FROM projection_links')).rows[0];
 expect(link.external_id).toBe('inbox-page');
 expect(task.notion_id).toBe(target==='english'?'inbox-page':'english-task-page');
 if(target==='english')expect(run.notion_synced_at).toBeNull();else expect(run.notion_synced_at).not.toBeNull();
 if(target==='english'){
  await pool.query("UPDATE task_runs SET notion_synced_at=NOW() WHERE id='run'");
  process.env.NOTION_API_KEY='fake';
  try{await syncNotionEntity(pool,{target:'notion',entity_type:'tasks',entity_id:'task'});}finally{if(old===undefined)delete process.env.NOTION_API_KEY;else process.env.NOTION_API_KEY=old;}
  expect((await snapshot()).notion_synced_at).not.toBeNull();
 }
});
it.each(['pending','directory','clear'])('真实 PG：%s 身份事务持锁时旧快照完成写入不得吞掉新关联',async path=>{
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/)[1];
 await pool.query("INSERT INTO tasks (id,title,payload,result,notion_id,notion_synced_at) VALUES ('task','task','{}','{}','old-page',now())");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01')");
 const rows=(await pool.query(select)).rows;
 const writer=await pool.connect();let running;
 try {
  await writer.query('BEGIN');
  const pid=(await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  let started;const ready=new Promise(resolve=>{started=resolve;});
  running=pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,snapshotTaskRelation:true,
   buildProps:r=>({task:r.task_page_id}),notionReq:async()=>{
    if(path==='pending')await saveTaskNotionPage(writer,'task','new-page');
    else if(path==='directory')await saveProjectedTaskNotionPage(writer,'task','new-page');
    else await clearTaskNotionPage(writer,'task','old-page');
    started();return{id:'run-page'};}});
  await ready;
  let blocked=false;
  for(let i=0;i<200&&!blocked;i++){
   blocked=(await pool.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',[pid])).rows[0].blocked;
   if(!blocked)await new Promise(resolve=>setTimeout(resolve,5));
  }
  expect(blocked).toBe(true);
  await writer.query('COMMIT');await running;
  const current=await snapshot();
  expect(current.notion_synced_at).toBeNull();
  expect((await pool.query(select)).rows[0].task_page_id).toBe(path==='clear'?null:'new-page');
 } finally { await writer.query('ROLLBACK').catch(()=>{});if(running)await running;writer.release(); }
});
it.each(['stored-page-conflict','cross-tenant'])('真实 PG：Agent %s 重投清除旧 Task 关联',async problem=>{
 const page='11111111-1111-1111-1111-111111111111', wrong='22222222-2222-2222-2222-222222222222';
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/)[1];
 const payload={tenant_id:'tenant-a',execution_mode:'agents-api-skill',notion_page_id:page};
 const context={source:'agents-api-skill',agent_api_skill:{task_id:'task',tenant_id:'tenant-a',notion_page_id:page}};
 await pool.query('INSERT INTO tasks (id,title,payload,result,tenant_id,notion_id,notion_synced_at) VALUES ($1,$2,$3,$4,$5,$6,now())',['task','task',JSON.stringify(payload),'{}',problem==='cross-tenant'?'tenant-b':'tenant-a',problem==='stored-page-conflict'?wrong:page]);
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ($1,'success','2020-01-01','run-page','2021-01-01','task',$2,'2020-01-01')",['run',JSON.stringify(context)]);
 const rows=(await pool.query(select)).rows;expect(rows).toHaveLength(1);
 let sent;const remote={Task:{relation:[{id:wrong}]}};
 await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>buildTaskRunNotionProperties({...r,task_page_id:taskRunProjectionPageId(r,page,page),task_relation_configured:true}),
  notionReq:async(_t,_p,method,body)=>{expect(method).toBe('PATCH');sent=body.properties;Object.assign(remote,sent);return{id:'run-page'};}});
 expect(sent.Task).toEqual({relation:[]});expect(remote.Task.relation).toEqual([]);
 expect((await pool.query(select)).rows).toHaveLength(0);
});
it('真实 PG：Agent 推送中关联身份变更，重试后清除旧关联',async()=>{
 const page='11111111-1111-1111-1111-111111111111',wrong='22222222-2222-2222-2222-222222222222';
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/)[1];
 const payload={tenant_id:'tenant-a',execution_mode:'agents-api-skill',notion_page_id:page};
 const context={source:'agents-api-skill',agent_api_skill:{task_id:'task',tenant_id:'tenant-a',notion_page_id:page}};
 await pool.query('INSERT INTO tasks (id,title,payload,result,tenant_id,notion_id,notion_synced_at) VALUES ($1,$2,$3,$4,$5,$6,now())',['task','task',JSON.stringify(payload),'{}','tenant-a',page]);
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,task_id,context,started_at) VALUES ($1,'success','2020-01-01','run-page','task',$2,'2020-01-01')",['run',JSON.stringify(context)]);
 const remote={};let calls=0;
 const send=async rows=>pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>buildTaskRunNotionProperties({...r,task_page_id:taskRunProjectionPageId(r,page,page),task_relation_configured:true}),
  notionReq:async(_t,_p,_m,body)=>{Object.assign(remote,body.properties);if(++calls===1)await pool.query("UPDATE tasks SET notion_id=$1 WHERE id='task'",[wrong]);return{id:'run-page'};}});
 await send((await pool.query(select)).rows);
 expect((await snapshot()).notion_synced_at).toBeNull();
 await send((await pool.query(select)).rows);
 expect(calls).toBe(2);expect(remote.Task.relation).toEqual([]);
 expect((await pool.query(select)).rows).toHaveLength(0);
});
it('真实 PG：Task 页面迟到后重投关联且完成后不再排队',async()=>{
 const page='11111111-1111-1111-1111-111111111111';
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/);
 expect(select).not.toBeNull();
 await pool.query("INSERT INTO tasks (id,title,payload,result,updated_at) VALUES ('task','task','{}','{}','2020-01-01')");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01')");
 // 与实际任务投影一致：只写 notion_id 和 notion_synced_at，不更新 updated_at。
 await pool.query("UPDATE tasks SET notion_id=$1, notion_synced_at=NOW() WHERE id='task'",[page]);
 const rows=(await pool.query(select[1])).rows;
 expect(rows).toHaveLength(1);
 let sent;
 await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>buildTaskRunNotionProperties({...r,task_page_id:taskRunProjectionPageId(r,page,page)}),
  notionReq:async(_t,_p,_m,body)=>{sent=body.properties;return{id:'run-page'};}});
 expect(sent.Task.relation).toEqual([{id:page}]);
 expect((await pool.query(select[1])).rows).toHaveLength(0);
});
it('真实 PG：推送中 Task 身份变化时保留重试',async()=>{
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/)[1];
 await pool.query("INSERT INTO tasks (id,title,payload,result,notion_id,notion_synced_at) VALUES ('task','task','{}','{}','old-page',now())");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','task','{}','2020-01-01')");
 const rows=(await pool.query(select)).rows;
 await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,snapshotTaskRelation:true,
  buildProps:r=>({task:r.task_page_id}),notionReq:async()=>{await pool.query("UPDATE tasks SET notion_id='new-page',notion_synced_at=now() WHERE id='task'");return{id:'run-page'};}});
 expect((await snapshot()).notion_synced_at).toBeNull();
 expect((await pool.query(select)).rows[0].task_page_id).toBe('new-page');
});
it('真实 PG：Task 正文失败前保存页面身份也会唤醒对应运行',async()=>{
 await pool.query("INSERT INTO tasks (id,title,payload,result,updated_at) VALUES ('task','task','{}','{}','2020-01-01'),('other','other','{}','{}','2020-01-01')");
 await pool.query("INSERT INTO task_runs (id,status,updated_at,notion_id,notion_synced_at,task_id,context,started_at) VALUES ('run','success','2020-01-01','run-page','2021-01-01','task','{}','2020-01-01'),('other-run','success','2020-01-01','other-page','2021-01-01','other','{}','2020-01-01')");
 await saveTaskNotionPage(pool,'task','new-page');
 const result=(await pool.query('SELECT id,notion_synced_at FROM task_runs ORDER BY id')).rows;
 expect(result[0].notion_synced_at).not.toBeNull();expect(result[1].notion_synced_at).toBeNull();
});
it('真实 PG：Agent 来源跨租户或非英文目标不得关联，但普通来源保留原行为',async()=>{
 const page='11111111-1111-1111-1111-111111111111',other='22222222-2222-2222-2222-222222222222';
 await pool.query('INSERT INTO tasks (id,notion_id,tenant_id,payload) VALUES ($1,$2,$3,$4)', ['task',page,'tenant-a',JSON.stringify({tenant_id:'tenant-a',execution_mode:'agents-api-skill',notion_page_id:page})]);
 await pool.query('INSERT INTO task_runs (id,status,updated_at,task_id,context) VALUES ($1,$2,$3,$4,$5)', ['run','success',v1,'task',JSON.stringify({source:'agents-api-skill',agent_api_skill:{task_id:'task',tenant_id:'tenant-b',notion_page_id:page}})]);
 const row=(await pool.query('SELECT r.*,t.notion_id AS task_page_id,t.tenant_id AS task_tenant_id,t.payload AS task_payload FROM task_runs r JOIN tasks t ON t.id=r.task_id')).rows[0];
 expect(taskRunProjectionPageId(row,page,page)).toBeNull();
 row.context.agent_api_skill.tenant_id='tenant-a';
 expect(taskRunProjectionPageId(row,other,page)).toBeNull();
 expect(taskRunProjectionPageId(row,page,page)).toBe(page);
 row.context={source:'ordinary'};
 expect(taskRunProjectionPageId(row,other,page)).toBe(page);
});
it.each(['create','patch','same'])('真实 PG：%s 中跨微秒变更，重试终态',async phase=>{
 const digest=phase==='same'?propsDigest({status:'running'}):null;
 await pool.query('INSERT INTO task_runs (id,status,updated_at,notion_id,notion_digest) VALUES ($1,$2,$3,$4,$5)',['run','running',v1,phase==='create'?null:'page',digest]);
 const row=await snapshot();let changed=false,posts=0,shown;
 const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 await push(row,notion,async()=>{if(!changed){changed=true;await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);}});
 let current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);current=await snapshot();expect(current.notion_synced_at).not.toBeNull();expect(shown).toBe('success');expect(posts).toBe(phase==='create'?1:0);
});
it.each(['old-first','new-first'])('真实 PG：并发次序 %s 不重复建页',async order=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 const old=await snapshot();await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);const newer=await snapshot();
 let posts=0,shown;const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 const [one,two]=order==='old-first'?[old,newer]:[newer,old];await Promise.all([push(one,notion),push(two,notion)]);
 const current=await snapshot();if(!current.notion_synced_at)await push(current,notion);
 expect(posts).toBe(1);expect(shown).toBe('success');expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：正文失败保留新页并重试',async()=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 let posts=0;const notion=async(_t,_p,method)=>{if(method==='POST')posts++;return{id:'page'};};
 await push(await snapshot(),notion,async()=>{throw Error('synthetic body failure');});
 const current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);expect(posts).toBe(1);expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：同一快照的两个推送竞争时只创建一个页面',async()=>{
 await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)',['run','running',v1]);
 const row=await snapshot();let posts=0,entered,unblock;
 const ready=new Promise(resolve=>{entered=resolve;});const gate=new Promise(resolve=>{unblock=resolve;});
 const notion=async()=>{posts++;entered();await gate;return{id:'page'};};
 const first=push(row,notion);await ready;await push(row,notion);unblock();await first;
 expect(posts).toBe(1);expect((await snapshot()).notion_id).toBe('page');
});
it('真实 PG：关联 Workflow 的历史运行完成同步后让出前 100 条',async()=>{
 const source=readFileSync(new URL('../../notion-push-sync.js',import.meta.url),'utf8');
 const select=source.match(/`(SELECT r\.\*, r\.updated_at::text AS snapshot_updated_at,[\s\S]*?LIMIT 100)`/);
 expect(select).not.toBeNull();
 await pool.query("INSERT INTO tasks (id,payload,result) VALUES ('task','{}','{}'); INSERT INTO projection_links (target,entity_type,entity_id,external_id) VALUES ('notion-directory','workflows','wf','workflow-page')");
 await pool.query(`INSERT INTO task_runs (id,status,updated_at,notion_id,notion_digest,notion_synced_at,task_id,workflow_id,context,started_at)
   SELECT 'run-'||n, 'running', '2020-01-01', 'page-'||n, $1,
     CASE WHEN n <= 100 THEN '2021-01-01'::timestamptz ELSE '2022-01-01'::timestamptz END,
     'task','wf','{}'::jsonb,'2020-01-01'::timestamptz FROM generate_series(1,101) n`,[propsDigest({status:'running'})]);
 const first=(await pool.query(select[1])).rows;
 expect(first).toHaveLength(100);expect(first.some(r=>r.id==='run-101')).toBe(false);
 const before=(await pool.query('SELECT clock_timestamp() AS now')).rows[0].now;
 for(const row of first) await push(row,async()=>{throw Error('相同指纹不应请求 Notion');});
 const synced=(await pool.query("SELECT min(notion_synced_at) AS oldest FROM task_runs WHERE id <> 'run-101'")).rows[0].oldest;
 expect(synced.getTime()).toBeGreaterThanOrEqual(before.getTime());
 const second=(await pool.query(select[1])).rows;
 expect(second.some(r=>r.id==='run-101')).toBe(true);
});
