import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { propsDigest, pushRegisteredRows } from '../../lib/notion-projection-engine.js';
let admin, pool, schema;
const v1='2026-12-11 00:00:00.123456+00', v2='2026-12-11 00:00:00.123457+00';
beforeAll(async()=>{
 const {DB_HOST,DB_PORT,DB_NAME,DB_USER,DB_PASSWORD}=process.env;
 if (!(['127.0.0.1','localhost'].includes(DB_HOST)||/^\/(?:private\/)?tmp\/projection-pg-[a-zA-Z0-9]+$/.test(DB_HOST||''))||DB_NAME!=='cecelia_scratch'||!/^\d+$/.test(DB_PORT||'')||!DB_USER||!DB_PASSWORD) throw Error('仅允许显式配置的本机 scratch 测试库');
 const config={host:DB_HOST,port:Number(DB_PORT),database:DB_NAME,user:DB_USER,password:DB_PASSWORD,connectionTimeoutMillis:3000};
 admin=new pg.Pool(config);
 if ((await admin.query('SELECT current_database() AS name')).rows[0].name!=='cecelia_scratch') throw Error('测试库身份不符');
 schema=`projection_race_${randomUUID().replaceAll('-','')}`;
 await admin.query(`CREATE SCHEMA ${schema}`);
 pool=new pg.Pool({...config,max:6,options:`-c search_path=${schema} -c statement_timeout=5000`});
 await pool.query('CREATE TABLE task_runs (id text PRIMARY KEY, status text, updated_at timestamptz NOT NULL, notion_id text, notion_digest text, notion_synced_at timestamptz)');
});
afterAll(async()=>{if(pool)await pool.end();if(admin){if(schema)await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}});
beforeEach(async()=>{await pool.query('DELETE FROM task_runs');});
const snapshot=async()=>(await pool.query('SELECT *,updated_at::text AS snapshot_updated_at FROM task_runs')).rows[0];
const push=(row,notionReq,syncBody=async()=>{})=>pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[row],buildProps:r=>({status:r.status}),notionReq,syncBody,snapshotGuard:true});
it.each(['create','patch','same'])('真实 PG：%s 中跨微秒变更，重试终态',async phase=>{
 const digest=phase==='same'?propsDigest({status:'running'}):null;
 await pool.query('INSERT INTO task_runs VALUES ($1,$2,$3,$4,$5,NULL)',['run','running',v1,phase==='create'?null:'page',digest]);
 const row=await snapshot();let changed=false,posts=0,shown;
 const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 await push(row,notion,async()=>{if(!changed){changed=true;await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);}});
 let current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);current=await snapshot();expect(current.notion_synced_at).not.toBeNull();expect(shown).toBe('success');expect(posts).toBe(phase==='create'?1:0);
});
it.each(['old-first','new-first'])('真实 PG：并发次序 %s 不重复建页',async order=>{
 await pool.query('INSERT INTO task_runs VALUES ($1,$2,$3,NULL,NULL,NULL)',['run','running',v1]);
 const old=await snapshot();await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);const newer=await snapshot();
 let posts=0,shown;const notion=async(_t,_p,method,body)=>{if(method==='POST')posts++;shown=body.properties.status;return{id:'page'};};
 const [one,two]=order==='old-first'?[old,newer]:[newer,old];await Promise.all([push(one,notion),push(two,notion)]);
 const current=await snapshot();if(!current.notion_synced_at)await push(current,notion);
 expect(posts).toBe(1);expect(shown).toBe('success');expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：正文失败保留新页并重试',async()=>{
 await pool.query('INSERT INTO task_runs VALUES ($1,$2,$3,NULL,NULL,NULL)',['run','running',v1]);
 let posts=0;const notion=async(_t,_p,method)=>{if(method==='POST')posts++;return{id:'page'};};
 await push(await snapshot(),notion,async()=>{throw Error('synthetic body failure');});
 const current=await snapshot();expect(current.notion_id).toBe('page');expect(current.notion_synced_at).toBeNull();
 await push(current,notion);expect(posts).toBe(1);expect((await snapshot()).notion_synced_at).not.toBeNull();
});
it('真实 PG：同一快照的两个推送竞争时只创建一个页面',async()=>{
 await pool.query('INSERT INTO task_runs VALUES ($1,$2,$3,NULL,NULL,NULL)',['run','running',v1]);
 const row=await snapshot();let posts=0,entered,unblock;
 const ready=new Promise(resolve=>{entered=resolve;});const gate=new Promise(resolve=>{unblock=resolve;});
 const notion=async()=>{posts++;entered();await gate;return{id:'page'};};
 const first=push(row,notion);await ready;await push(row,notion);unblock();await first;
 expect(posts).toBe(1);expect((await snapshot()).notion_id).toBe('page');
});
