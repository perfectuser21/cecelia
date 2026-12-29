import { randomUUID } from 'node:crypto';
import pg from 'pg';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { readTools } from '../../../../mcp-readonly/src/director-reads.js';
import { registerTaskReadRoutes } from '../../routes/task-read-routes.js';
import { registerManagement } from '../../../../mcp-readonly/src/director-management.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
const target=new URL(process.env.TEST_DB_URL);
if (!['localhost','127.0.0.1'].includes(target.hostname) || target.pathname!=='/cecelia_scratch' || target.search || target.hash) throw Error('director_fixture_requires_local_scratch');
const schema='director_exit_'+randomUUID().replaceAll('-','');
const admin=new pg.Pool({connectionString:process.env.TEST_DB_URL});
let pool,tools;
const id=randomUUID(),project=randomUUID(),area=randomUUID(),run=randomUUID();
const route=randomUUID();
const serial={status:'serial',resolver:'director-exact-scope-v1',map_node:'F1',gap:'request_binding_missing'};
const claimed='2026-01-01 00:00:00+00';
const launch={schema_version:'fleet-coding-start/v1',status:'accepted',task_id:id,run_id:run,repo:'perfectuser21/cecelia',branch:'cp-test',machine_id:'us-mac-m4',account_id:'team6'};
const receipt={...launch,schema_version:'fleet-coding-inspect/v1',status:'exited',claimed_by:'worker',claimed_at:claimed,exit_code:1,signal:null,observed_at:'2026-01-01T00:01:00Z',retry_safe:false,private:'机密'};
beforeAll(async()=>{
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool=new pg.Pool({connectionString:process.env.TEST_DB_URL,options:`-c search_path=${schema}`});
  await pool.query(`CREATE TABLE tasks(id uuid PRIMARY KEY,project_id uuid,area_id uuid,status text,task_type text,executor_kind text,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb,blocked_reason text,title text);
    CREATE TABLE task_runs(task_id uuid,run_id text,status text,started_at timestamptz,ended_at timestamptz,error_message text,context jsonb,result jsonb);
    CREATE TABLE work_routing_receipts(id uuid PRIMARY KEY,task_id uuid,evidence jsonb,supersedes_receipt_id uuid);
    CREATE TABLE task_events(task_id uuid,event_type text,payload jsonb)`);
  await pool.query(`INSERT INTO tasks VALUES($1,$2,$3,'blocked','codex_dev','external-worker','worker',$4,$5,'{}','managed_coding_worker_exited','任务')`,[id,project,area,claimed,{current_run_id:run,branch:'cp-test',base_repo:'perfectuser21/cecelia',secret:'机密',routing_receipt_id:route,director_coding_scope:serial}]);
  await pool.query('INSERT INTO work_routing_receipts VALUES($1,$2,$3,NULL)',[route,id,{director_coding_scope:serial}]);
  receipt.claimed_at=(await pool.query('SELECT claimed_at::text FROM tasks WHERE id=$1',[id])).rows[0].claimed_at;
  await pool.query(`INSERT INTO task_runs VALUES($1,$2,'failed','2026-01-01 00:00:00+00','2026-01-01 00:01:00+00','managed_coding_worker_exited',$3,$4)`,[id,run,{coding_launch:launch},{exit_code:1,managed_coding_exit:receipt}]);
  await pool.query("INSERT INTO task_events VALUES($1,'managed_coding_exit_reconciled',$2)",[id,receipt]);
  const app=express(),router=express.Router();registerTaskReadRoutes(router,pool);app.use('/tasks',router);
  tools=readTools({areaId:area,task:async(projectId,taskId)=>{const res=await request(app).get(`/tasks/${taskId}`).query({director_project:projectId});if(res.status!==200) throw Error('读取失败');return res.body;}});
});
afterAll(async()=>{await pool?.end();await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await admin.end();});
it('真实项目入口仅在原运行、退出回执和审计事件一致时展示固定状态',async()=>{
  const read=()=>tools.get_task_result.run({project_id:project,task_id:id});
  const result=await read();
  expect(result.task).toMatchObject({reason:'managed_coding_worker_exited',diagnostic:{exit_code:1,signal:null,recovery:'candidate_missing',evidence_missing:['ship_candidate'],next_step:'verify_candidate_registration'}});
  expect(JSON.stringify(result)).not.toContain('机密');
  const server=new McpServer({name:'director-test',version:'1'}), client=new Client({name:'test',version:'1'});
  registerManagement(server,{get_task_result:tools.get_task_result});
  const [caller,receiver]=InMemoryTransport.createLinkedPair();await server.connect(receiver);await client.connect(caller);
  try {
    const response=await client.callTool({name:'get_task_result',arguments:{project_id:project,task_id:id}});
    expect(response.isError).not.toBe(true);
    const data=JSON.parse(response.content[0].text);
    expect(data.task.diagnostic).toMatchObject({exit_code:1,recovery:'candidate_missing',pr_resume_scope:'not_frozen'});
    expect(JSON.stringify(response)).not.toContain('机密');
  } finally {await client.close();await server.close();}
  const frozen={status:'frozen',resolver:'director-cecelia-f1-v1',map_node:'F1',exact_paths:['机密']};
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$1)",[frozen]);
  expect((await read()).task.diagnostic.pr_resume_scope).toBe('unavailable');
  await pool.query('UPDATE work_routing_receipts SET evidence=$1',[{director_coding_scope:frozen}]);
  const scoped=await read();
  expect(scoped.task.diagnostic.pr_resume_scope).toBe('frozen_f1');
  expect(JSON.stringify(scoped)).not.toContain('机密');
  await pool.query('INSERT INTO work_routing_receipts VALUES($1,$2,$3,$4)',[randomUUID(),id,{},route]);
  expect((await read()).task.diagnostic.pr_resume_scope).toBe('unavailable');
  const racing={query:async(sql,args)=>{const result=await pool.query(sql,args);
    if(sql==='SELECT * FROM tasks WHERE id = $1') await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($1::text))",[randomUUID()]);
    return result;}};
  const raceApp=express(),raceRouter=express.Router();registerTaskReadRoutes(raceRouter,racing);raceApp.use('/tasks',raceRouter);
  const raced=await request(raceApp).get(`/tasks/${id}`).query({director_project:project});
  expect(raced.body.managed_coding_exit).toBeUndefined();
  await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($1::text))",[run]);
  await expect(tools.get_task_result.run({project_id:randomUUID(),task_id:id})).rejects.toThrow();
  await pool.query("UPDATE task_events SET payload='{}'");
  expect((await read()).task.reason).toBe('reason_unavailable');
  await pool.query('UPDATE task_events SET payload=$1',[receipt]);
  for (const forged of [
    {...receipt,claimed_by:'other'}, {...receipt,retry_safe:true}, {...receipt,status:'running'},
    {...receipt,account_id:'team2'}, {...receipt,observed_at:'2099-01-01T00:00:00Z'},
  ]) {
    await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit}',$1)",[forged]);
    await pool.query('UPDATE task_events SET payload=$1',[forged]);
    expect((await read()).task.reason).toBe('reason_unavailable');
  }
  const forged={...receipt,run_id:randomUUID()};
  await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit}',$1)",[forged]);
  await pool.query("UPDATE task_events SET payload=$1",[forged]);
  expect((await read()).task.reason).toBe('reason_unavailable');
  await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit}',$1)",[receipt]);
  await pool.query("UPDATE task_events SET payload=$1",[receipt]);
  await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{exit_code}','0')");
  expect((await read()).task.reason).toBe('reason_unavailable');
});
