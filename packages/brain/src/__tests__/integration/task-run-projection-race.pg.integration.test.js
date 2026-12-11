import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { propsDigest, pushRegisteredRows } from '../../lib/notion-projection-engine.js';
import { taskRunProjectionPageId } from '../../lib/notion-agent-api-selection.js';
import { buildTaskRunNotionProperties } from '../../notion-push-sync.js';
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
   CREATE TABLE tasks (id text PRIMARY KEY, title text, notion_id text, tenant_id text, payload jsonb, result jsonb, updated_at timestamptz, notion_synced_at timestamptz);
   CREATE TABLE run_definition_bindings (run_id text, workflow_id text, workflow_definition_version_id text);
   CREATE TABLE workflow_definition_versions (id text, workflow_id text, payload jsonb, source_commit text);
   CREATE TABLE projection_links (target text, entity_type text, entity_id text, external_id text)`);
});
afterAll(async()=>{if(pool)await pool.end();if(admin){if(schema)await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}});
beforeEach(async()=>{await pool.query('TRUNCATE task_runs, tasks, run_definition_bindings, workflow_definition_versions, projection_links');});
const snapshot=async()=>(await pool.query('SELECT *,updated_at::text AS snapshot_updated_at FROM task_runs')).rows[0];
const push=(row,notionReq,syncBody=async()=>{})=>pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[row],buildProps:r=>({status:r.status}),notionReq,syncBody,snapshotGuard:true});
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
 await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows,snapshotGuard:true,
  buildProps:r=>buildTaskRunNotionProperties({...r,task_page_id:taskRunProjectionPageId(r,page,page)}),
  notionReq:async(_t,_p,_m,body)=>{sent=body.properties;return{id:'run-page'};}});
 expect(sent.Task.relation).toEqual([{id:page}]);
 expect((await pool.query(select[1])).rows).toHaveLength(0);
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
 await pool.query("INSERT INTO tasks (id,payload,result) VALUES ('task','{}','{}'); INSERT INTO projection_links VALUES ('notion-directory','workflows','wf','workflow-page')");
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
