import pg from 'pg';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';

vi.mock('../../routes/coding-merge-gate.js',()=>({
 createCodingCandidateHandler:()=>()=>async(req,res)=>res.status(200).json({verdict:'pass',task_id:req.query.task_id,head:req.query.head,base:req.query.base}),
}));
const schema='pr_candidate_epoch_'+randomUUID().replaceAll('-','');
let admin,pool;
beforeAll(async()=>{
 const database=process.env.DB_NAME||'cecelia_scratch';
 if(database!=='cecelia_scratch'&&!(process.env.CI==='true'&&database==='cecelia_test'))throw Error('requires scratch');
 const cfg={database,host:process.env.DB_HOST||'/tmp',user:process.env.DB_USER||process.env.USER,password:process.env.DB_PASSWORD||'',port:Number(process.env.DB_PORT||5432)};
 admin=new pg.Client(cfg);await admin.connect();await admin.query(`CREATE SCHEMA "${schema}"`);
 pool=new pg.Pool({...cfg,options:`-c search_path=${schema}`});
 await pool.query('CREATE TABLE tasks(id uuid PRIMARY KEY,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb)');
});
afterAll(async()=>{if(pool)await pool.end();if(admin){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();}});
it('真实路由用 PostgreSQL 微秒精度比较等价 epoch',async()=>{
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const id=randomUUID(),run=randomUUID(),repo='perfectuser21/cecelia',branch='cp-test',head='a'.repeat(40),main='b'.repeat(40);
 const url=`https://github.com/${repo}/pull/41`, iso='2026-12-28T00:00:00.123456Z';
 const result={ship_candidate:{task_id:id,actor:'worker',current_run_id:run,repo,pr_number:41,pr_url:url,head_sha:head}};
 await pool.query('INSERT INTO tasks VALUES($1,$2,$3::timestamptz,$4,$5)',[id,'worker',iso,{current_run_id:run},result]);
 const reservation={schema_version:'managed-workspace-resume/v2',repo,branch,base_sha:'c'.repeat(40),scope:{},claimed_by:'worker',claim_epoch:iso,pr:{number:41,url}};
 const remote={repo,branch,number:41,url,head,main};
 const router=express.Router(),app=express();registerTaskReadRoutes(router,pool,{managedPrCandidateOptions:{
  readReservation:async()=>structuredClone(reservation),readRemote:async()=>structuredClone(remote)}});app.use('/tasks',router);
 const get=()=>request(app).get(`/tasks/${id}/managed-pr-candidate`).query({run_id:run});
 const stored=(await pool.query('SELECT claimed_at::text AS epoch FROM tasks WHERE id=$1',[id])).rows[0].epoch;
 expect(stored).not.toBe(iso);
 const valid=await get();expect(valid.status,JSON.stringify(valid.body)).toBe(200);expect(valid.body.claim_epoch).toBe(iso);
 reservation.claim_epoch='2026-12-28T00:00:00.123457Z';expect((await get()).status).toBe(409);
});
