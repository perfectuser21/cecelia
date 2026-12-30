import { seedWorkspaceInspect } from '../helpers/workspace-inspect-delivery.js';
import { randomUUID } from 'node:crypto';
import { seedNoChange } from '../helpers/no-change-seed.js';
import pg from 'pg';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { completeNoChange } from '../../lib/no-change-review.js';
import { codingPathwayReadbackTerminalStatus } from '../../lib/coding-pathway-completion.js';

const schema='no_change_'+randomUUID().replaceAll('-','');
let admin,pool;
beforeAll(async()=>{
 const database=process.env.DB_NAME||'cecelia_scratch';
 if(database!=='cecelia_scratch'&&!(process.env.CI==='true'&&database==='cecelia_test'))throw Error('requires scratch');
 const cfg={database,host:process.env.DB_HOST||'/tmp',user:process.env.DB_USER||process.env.USER,password:process.env.DB_PASSWORD||'',port:Number(process.env.DB_PORT||5432)};
 admin=new pg.Client(cfg);await admin.connect();await admin.query(`CREATE SCHEMA "${schema}"`);
 pool=new pg.Pool({...cfg,options:`-c search_path=${schema}`});
 await pool.query(`CREATE TABLE tasks(id uuid PRIMARY KEY,title text,description text,area_id uuid,project_id uuid,
  task_type text,status text,executor_kind text,claimed_by text,claimed_at timestamptz,payload jsonb,result jsonb,
  pr_url text,pr_status text,pr_merged_at timestamptz,blocked_reason text,blocked_at timestamptz,blocked_until timestamptz,
  blocked_detail jsonb,error_message text,updated_at timestamptz,completed_at timestamptz);
  CREATE TABLE task_runs(id uuid DEFAULT gen_random_uuid(),task_id uuid,run_id text,status text,started_at timestamptz,ended_at timestamptz,error_message text,context jsonb,result jsonb);
  CREATE TABLE work_routing_receipts(id uuid,task_id uuid,source text,source_id text,canonical_task_type text,work_kind text,orchestrator text,repo text,evidence jsonb,supersedes_receipt_id uuid);
  CREATE TABLE task_events(id uuid DEFAULT gen_random_uuid(),task_id uuid,event_type text,payload jsonb);
  CREATE TABLE task_leases(task_id uuid,claimer text,claimed_at timestamptz,released_at timestamptz,source text,lease_until timestamptz);
  CREATE TABLE callback_queue(task_id uuid,run_id text,processed_at timestamptz);
  CREATE TABLE device_locks(device_name text,locked_by text);
  CREATE TABLE capacity_reservations(task_id uuid,status text);
  CREATE TABLE headed_task_takeovers(task_id uuid);
  CREATE TABLE kernel_controller_sessions(task_id uuid,status text);
  CREATE TABLE initiative_runs(current_task_id uuid,phase text);
  CREATE TABLE projection_commands(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),target text,external_id text,entity_type text,entity_id uuid,
    command_type text,payload jsonb DEFAULT '{}',status text DEFAULT 'pending',attempts integer DEFAULT 0,
    available_at timestamptz DEFAULT NOW(),reason text,created_at timestamptz DEFAULT NOW(),leased_at timestamptz,processed_at timestamptz,
    UNIQUE(target,external_id,command_type));
  CREATE TABLE cecelia_events(event_type text,source text,payload jsonb);`);
});
afterAll(async()=>{if(pool)await pool.end();if(admin){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end();}});
const fixture=()=>seedNoChange(pool);

it('独立有头操作人核对原始授权、退出、逐项证据和当前基线后原子完成，保留调查',async()=>{
 const {input,main,identity}=await fixture();
 const result=await completeNoChange({pool,input},{readMain:async()=>main,terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})});
 expect(result.status).toBe('completed');
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[input.task_id])).rows[0];
 expect(task.status).toBe('completed');expect(task.result.ci_duplicate_investigation.verdict).toBe('no_remaining_duplicate_execution');
 expect(codingPathwayReadbackTerminalStatus(task,input.task_id)).toBe('completed');
 task.result.coding_no_change_verification.report+=' ';
 expect(codingPathwayReadbackTerminalStatus(task,input.task_id)).toBeNull();
});
it.each(['report','authority','stopped','changed_main','authorization','checks','criterion','run','candidate','other_run','lease','same_lease','route_hash','evidence','pending','evidence_review','operator_approval','model_binding','authority_expired','authority_released','authority_conflict','authority_cancel','authority_route','device','capacity','takeover','kernel','initiative','runtime','worker','workspace'])('未经证实的 %s 不得结单',async kind=>{
 const {input,main,identity}=await fixture();
 if(kind==='report'){const x=JSON.parse(input.report);x.verifier=input.claimer;input.report=JSON.stringify(x);}
 if(kind==='authority')input.authority_claimer='other';
 if(kind==='authority_route')await pool.query("UPDATE work_routing_receipts SET orchestrator='headed-session' WHERE task_id=$1",[input.authority_id]);
 if(kind.startsWith('authority_') && kind!=='authority_cancel')await pool.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,released_at,source,lease_until)
  VALUES($1,$2,$3::timestamptz,${kind==='authority_released'?'now()':'NULL'},'claim',${kind==='authority_expired'?"now()-interval '1 minute'":"now()+interval '1 hour'"})`,
  [input.authority_id,kind==='authority_conflict'?'other':input.authority_claimer,input.authority_epoch]);
 if(kind==='authority_cancel')await pool.query("INSERT INTO projection_commands(entity_id,entity_type,command_type) VALUES($1,'tasks','cancel_requested')",[input.authority_id]);
 if(kind==='authorization'){const x=JSON.parse(input.report);x.authorization_review.decision='denied';input.report=JSON.stringify(x);}
 if(kind==='checks'){const x=JSON.parse(input.report);x.applicable_checks=[];input.report=JSON.stringify(x);}
 if(kind==='criterion'){const x=JSON.parse(input.report);x.criteria.pop();input.report=JSON.stringify(x);}
 if(kind==='run')input.run_id=randomUUID();
 if(kind==='candidate')await pool.query("UPDATE tasks SET result=result||'{\"ship_candidate\":{}}'::jsonb WHERE id=$1",[input.task_id]);
 if(kind==='other_run')await pool.query("INSERT INTO task_runs(task_id,run_id,status,started_at) VALUES($1,$2,'running',now())",[input.task_id,randomUUID()]);
 if(kind==='same_lease')await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at) VALUES($1,$2,$3::timestamptz)",[input.task_id,input.claimer,input.claim_epoch]);
 if(kind==='route_hash')await pool.query("UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_machine,request_hash}',to_jsonb(repeat('f',64))) WHERE task_id=$1",[input.task_id]);
 if(kind==='evidence'){const x=JSON.parse(input.report);x.core_verification.evidence_sha256='';input.report=JSON.stringify(x);}
 if(kind==='pending'){const x=JSON.parse(input.report);x.pending_criteria=['未完成'];input.report=JSON.stringify(x);}
 if(kind==='evidence_review'){const x=JSON.parse(input.report);x.evidence_review.entries.pop();input.report=JSON.stringify(x);}
 if(kind==='operator_approval'){const x=JSON.parse(input.report);x.approved_by=input.claimer;input.report=JSON.stringify(x);}
 if(kind==='model_binding')await pool.query("UPDATE tasks SET payload=payload||'{\"director_request_options\":{}}'::jsonb WHERE id=$1",[input.task_id]);
 if(kind==='lease')await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at) VALUES($1,'other',now())",[input.task_id]);
 if(kind==='device')await pool.query('INSERT INTO device_locks(locked_by) VALUES($1)',[input.task_id]);
 if(kind==='capacity')await pool.query("INSERT INTO capacity_reservations(task_id,status) VALUES($1,'active')",[input.task_id]);
 if(kind==='takeover')await pool.query('INSERT INTO headed_task_takeovers(task_id) VALUES($1)',[input.task_id]);
 if(kind==='kernel')await pool.query("INSERT INTO kernel_controller_sessions(task_id,status) VALUES($1,'active')",[input.task_id]);
 if(kind==='initiative')await pool.query("INSERT INTO initiative_runs(current_task_id,phase) VALUES($1,'running')",[input.task_id]);
 if(kind==='workspace'){const x=JSON.parse(input.report);x.workspace_inspection.clean=false;input.report=JSON.stringify(x);}
 if(kind==='stopped')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[input.task_id]);
 await expect(completeNoChange({pool,input},{readMain:async()=>kind==='changed_main'?'c'.repeat(40):main,terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(kind==='runtime'?[input.task_id]:[]),runs:new Set()}),inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:kind==='worker'?2:1,signal:null})})).rejects.toMatchObject({code:'NO_CHANGE_UNCONFIRMED'});
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
});
it.each([true,false])('受保护预约 %s 决定验签 inspect 能否无改动结单',async reserved=>{
 const {input,main,identity}=await fixture(); const {inspected}=await seedWorkspaceInspect(pool,input.task_id);
 if(!reserved)await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[input.task_id]);
 const deps={readMain:async()=>main,terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
  inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})};
 if(reserved){
  expect(await completeNoChange({pool,input},deps)).toMatchObject({status:'completed'});
  expect(await completeNoChange({pool,input},deps)).toMatchObject({status:'completed',replay:true});
  const row=(await pool.query('SELECT context FROM task_runs WHERE task_id=$1 AND run_id=$2',[input.task_id,input.run_id])).rows[0];
  expect(row.context.coding_launch).toEqual(inspected);
  expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='coding_no_change_verified'",[input.task_id])).rows[0].n).toBe(1);
 }else{
  await expect(completeNoChange({pool,input},deps)).rejects.toMatchObject({code:'NO_CHANGE_UNCONFIRMED'});
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
 }
});
it('重放只读回同一个回执，改动报告不能替换',async()=>{
 const {input,main,identity}=await fixture();const deps={readMain:async()=>main,terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})};
 const first=await completeNoChange({pool,input},deps);
 expect(await completeNoChange({pool,input},deps)).toMatchObject({status:'completed',replay:true,receipt:first.receipt});
 await expect(completeNoChange({pool,input:{...input,report:input.report+' '}},deps)).rejects.toBeTruthy();
 expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='coding_no_change_verified'",[input.task_id])).rows[0].n).toBe(1);
});
it('收到任务停止闸时不进入终态',async()=>{
 const {input,main,identity}=await fixture();const db=await pool.connect();
 try{await db.query('BEGIN');await db.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0))",[input.task_id]);
  await expect(completeNoChange({pool,input},{readMain:async()=>main,terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})})).rejects.toBeTruthy();
  expect((await db.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
 }finally{await db.query('ROLLBACK');db.release();}
});
it('内服认证入口执行真实 GitHub 读取器与 PG 终态，匿名请求不能进入',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const {input,main,identity}=await fixture();const previousToken=process.env.CECELIA_INTERNAL_TOKEN;
 const fetchFn=async (url,options)=>{
  expect(options.headers.Authorization).toBe('Bearer fixture-token');
  expect(new URL(url).origin).toBe('https://api.github.com');
  url=String(url);
  let data;
  if(url.endsWith('/branches/main'))data={commit:{sha:main}};
  else if(url.endsWith('/required_status_checks'))data={contexts:['required'],checks:[{context:'required',app_id:123}]};
  else if(url.includes('/check-runs?'))data={total_count:1,check_runs:[{name:'required',head_sha:main,status:'completed',conclusion:'success',app:{id:123},started_at:'2026-01-01'}]};
  else if(url.includes('/status?'))data={statuses:[]};
  else if(url.includes('/git/ref/heads/'))data={object:{sha:'a'.repeat(40)}};
  else if(url.includes('/pulls?'))data=[];
  else throw Error('unexpected URL');
  return {ok:true,status:200,json:async()=>data};
 };
 try{process.env.CECELIA_INTERNAL_TOKEN='test-internal-token';
  const app=express().use(express.json(),createCodingMergeGateRouter({pool,noChangeOptions:{fetchFn,tokenFn:async()=>'fixture-token',
   readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})}}));
  expect((await request(app).post('/no-change/complete').send(input)).status).toBe(401);
  expect((await request(app).get('/no-change/authority/'+input.authority_id)).status).toBe(401);
  const authority=await request(app).get('/no-change/authority/'+input.authority_id).set('X-Internal-Token','test-internal-token');
  expect(authority.status).toBe(200);
  expect(authority.body).toMatchObject({task_id:input.authority_id,claimer:input.authority_claimer,authority_epoch:input.authority_epoch,status:'in_progress'});
  const response=await request(app).post('/no-change/complete').set('X-Internal-Token','test-internal-token').send(input);
  expect(response.status).toBe(200);expect(response.body.status).toBe('completed');
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('completed');
 }finally{if(previousToken===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=previousToken;}
});
it('操作单租约在最终远端复核时到期，不能提交终态',async()=>{
 const {input,main,identity}=await fixture();
 await pool.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until)
  VALUES($1,$2,$3::timestamptz,'claim',clock_timestamp()+interval '1 second')`,[input.authority_id,input.authority_claimer,input.authority_epoch]);
 let calls=0;
 await expect(completeNoChange({pool,input},{readMain:async()=>{if(++calls===2)await new Promise(resolve=>setTimeout(resolve,1100));return main;},
  terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
  inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})})).rejects.toMatchObject({code:'NO_CHANGE_UNCONFIRMED'});
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
});
it.each([1,2])('第 %s 次外部核验期间真实取消先行应用，后续结单被拒绝',async when=>{
 const {input,main,identity}=await fixture();let calls=0,applied;
 const {recordProjectionCommand,applyProjectionCommands}=await import('../../projection/commands.js');
 await expect(completeNoChange({pool,input},{readMain:async()=>{
  if(++calls===when){await recordProjectionCommand(pool,{target:'test',externalId:input.task_id,entityId:input.task_id,commandType:'cancel_requested'});
   applied=await applyProjectionCommands(pool);}
  return main;
 },terminalHook:async()=>{},readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
 inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})})).rejects.toBeTruthy();
 expect(applied.applied).toBeGreaterThanOrEqual(1);
 expect((await pool.query('SELECT status FROM projection_commands WHERE entity_id=$1',[input.task_id])).rows).toEqual([{status:'applied'}]);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('cancelled');
});
it.each(['gpt-6.1-terra','gpt-6.1-sol','gpt-6.2-sol','gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra'].flatMap(model=>['medium','high','xhigh'].map(effort=>[model,effort])))('冻结 %s 与 %s 强度的原请求仍可按相同授权完成',async(model,effort)=>{
 const {input,main,identity}=await fixture();
 const {digest}=await import('../../orchestrator/commander-decision.js');
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[input.task_id])).rows[0];
 const p=task.payload,options={model,reasoning_effort:effort,coding_task_type:'bug_fix',...(model.endsWith('-astra')&&{service_tier:'fast'})};
 const original={kind:'coding',area_id:task.area_id,project_id:task.project_id,request_id:p.director_request_id,
  title:task.title,goal:task.description,depends_on:p.depends_on,...options};
 const requestHash=digest(original);
 await pool.query(`UPDATE tasks SET payload=payload||$2::jsonb WHERE id=$1`,[input.task_id,
  {...options,director_request_options:options,director_request_hash:requestHash}]);
 await pool.query(`UPDATE work_routing_receipts SET evidence=jsonb_set(evidence,'{director_machine,request_hash}',to_jsonb($2::text))
  || jsonb_build_object('director_model_selection',$3::jsonb) WHERE task_id=$1`,[input.task_id,requestHash,options]);
 const report=JSON.parse(input.report);report.request_hash=requestHash;input.report=JSON.stringify(report);
 expect((await completeNoChange({pool,input},{readMain:async()=>main,terminalHook:async()=>{},
  readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
  inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})})).status).toBe('completed');
});

it('历史交付只经双决策、独立证据与现役 Director 新回执完成，保留失败运行',async()=>{
 const {historicalDeliveryCase}=await import('../helpers/historical-delivery-case.js');
 await historicalDeliveryCase(pool,await fixture());
});
