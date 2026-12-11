import { afterAll, beforeAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pushRegisteredRows } from '../../lib/notion-projection-engine.js';
let admin, schema;
export let pool;
export const v1='2020-01-01 00:00:00.123456+00', v2='2020-01-01 00:00:00.123457+00';
beforeAll(async()=>{
 let {DB_HOST,DB_PORT,DB_NAME,DB_USER,DB_PASSWORD}=process.env;
 // 夜间全量跑道的主库是 cecelia_test，专用 scratch 地址由该步骤单独提供。
 if (process.env.CI==='true' && DB_NAME!=='cecelia_scratch' && (process.env.TEST_DB_URL || process.env.TEST_DATABASE_URL)) {
  const url=new URL((process.env.TEST_DB_URL || process.env.TEST_DATABASE_URL));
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
 await pool.query(`CREATE TABLE task_runs (id text PRIMARY KEY, status text, updated_at timestamptz NOT NULL, notion_id text, notion_digest text, notion_synced_at timestamptz
)`);
});
afterAll(async()=>{if(pool)await pool.end();if(admin){if(schema)await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}});
beforeEach(async()=>{await pool.query('TRUNCATE task_runs');});
export const snapshot=async()=>(await pool.query('SELECT *,updated_at::text AS snapshot_updated_at FROM task_runs')).rows[0];
export const push=(row,notionReq,syncBody=async()=>{})=>pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[row],buildProps:r=>({status:r.status}),notionReq,syncBody,snapshotGuard:true});
