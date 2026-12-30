import {createHash,randomUUID} from 'node:crypto';
import {expect,vi} from 'vitest';
import express from 'express';
import request from 'supertest';
import {createCodingMergeGateRouter} from '../../routes/coding-merge-gate.js';
import {registerTaskReadRoutes} from '../../routes/task-read-routes.js';
import {managedCiRecoveryMutationError,codingPathwayMutationError} from '../../lib/coding-pathway-completion.js';
import {buildTerminalUpdate} from '../../lib/task-terminal.js';

export async function historicalDeliveryCase(pool,{input,identity}) {
 const {task_id,authority_id,authority_epoch,run_id}=input;
 const scope_decision_id=randomUUID(),delivery_decision_id=randomUUID();
 const paths=Array.from({length:7},(_,i)=>'packages/test/file'+i+'.js'),original_sha='b'.repeat(40);
 const scope='仅原单 '+task_id+'，perfectuser21/cecelia #42，原候选 '+original_sha+'。限定 '+paths.join('、')+'。';
 const closure='仅原单 '+task_id+'，perfectuser21/cecelia #42，按 '+scope_decision_id+' 已授权范围，核对 7 文件。';
 const hash=text=>createHash('sha256').update('授权\n'+text+'\n证据').digest('hex');
 vi.doMock('../../lib/historical-decision-pins.js',()=>({scopeDigest:hash(scope),deliveryDigest:hash(closure)}));
 await pool.query(`CREATE TABLE harness_gaps(source_task_id uuid,status text);
   CREATE TABLE harness_gap_dependencies(source_task_id uuid,status text);
   CREATE TABLE task_dependencies(from_task_id uuid,edge_type text,status text);
   CREATE TABLE projects(id uuid PRIMARY KEY,area_id uuid);CREATE TABLE decisions(id uuid PRIMARY KEY,topic text,decision text,reason text,status text,made_by text,author text,superseded_by uuid);
   ALTER TABLE work_routing_receipts ADD pipeline text DEFAULT 'agent_development',ADD anchor_generation int DEFAULT 1,ADD created_at timestamptz DEFAULT now(),
     ADD router_version text DEFAULT 'work-router-v1',ADD change_kind text DEFAULT 'capability_change',
     ADD impact_contract_required boolean DEFAULT false,ADD map_scope jsonb DEFAULT '["F1"]',
     ADD map_scope_validation_version text DEFAULT 'active-business-node-v1';`);
 await pool.query(`INSERT INTO decisions VALUES ($1,'授权',$2,'证据','active','user','user',NULL),($3,'授权',$4,'证据','active','user','user',NULL)`,
   [scope_decision_id,scope,delivery_decision_id,closure]);
 await pool.query("UPDATE tasks SET result=result-'ci_duplicate_investigation',blocked_at=now() WHERE id=$1",[task_id]);
 const {project_id}= (await pool.query('SELECT project_id FROM tasks WHERE id=$1',[task_id])).rows[0];
 await pool.query('INSERT INTO projects SELECT project_id,area_id FROM tasks WHERE id=$1',[task_id]);
 const frozen={model:'gpt-6.1-terra',coding_task_type:'general',reasoning_effort:'medium'};
 const serial={gap:'request_binding_missing',status:'serial',map_node:'F1',resolver:'director-exact-scope-v1'};
 await pool.query('UPDATE tasks SET payload=payload||$2::jsonb WHERE id=$1',[task_id,
   {...frozen,change_kind:'capability_change',director_request_options:{},director_coding_scope:serial,map_scope:['F1']}]);
 await pool.query("UPDATE work_routing_receipts SET evidence=(evidence-'director_machine')||$2::jsonb WHERE task_id=$1",
   [task_id,{director_coding_scope:serial,director_model_selection:frozen}]);
 const authority_claimer='interactive-dev-skill';
 await pool.query(`UPDATE tasks SET project_id=$2,claimed_by=$3,task_type='dev',payload=payload||$4::jsonb WHERE id=$1`,
  [authority_id,project_id,authority_claimer,{branch:'cp-verify',change_kind:'capability_change',orchestrator:'headed-session',repo:'cecelia',work_kind:'coding_mutation'}]);
 await pool.query(`UPDATE work_routing_receipts SET canonical_task_type='dev',work_kind='coding_mutation',repo='cecelia',
   orchestrator='headed-session',impact_contract_required=true,pipeline='headed_development',evidence='{"branch":"cp-verify"}' WHERE task_id=$1`,[authority_id]);
 const body={task_id,run_id,authority_id,authority_epoch,authority_claimer,scope_decision_id,delivery_decision_id,comment_id:1,ci_run_id:2,deploy_run_id:3};
 const inspect=async({shippingRead})=>{
  expect(shippingRead).toBe(true);
  return {...identity,status:'exited',schema_version:'fleet-coding-inspect/v1',exit_code:1,signal:null};
 };
 const owners={ok:true,ids:new Set(),runs:new Set()};
 const version='c'.repeat(40),head_sha='d'.repeat(40),merge_sha='e'.repeat(40),invocation='1'.repeat(32);
 let events=[],restarted=false,drift=false,stopDuringCheck=false;
 const verifyGithub=vi.fn(async params=>{
  expect(params).toEqual({pr_number:42,branch:'cp-no-change',base_sha:'a'.repeat(40),original_sha,paths,comment_id:1,ci_run_id:2,deploy_run_id:3});
  const db=await pool.connect();
  try {await db.query('BEGIN');await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT',[task_id]);}
  finally {await db.query('ROLLBACK');db.release();}
  if(stopDuringCheck)await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'owner_hold','{}')",[authority_id]);
  return {...params,pr_url:'https://github.com/perfectuser21/cecelia/pull/42',head_sha,merge_sha,deployed_sha:merge_sha,
   merged_at:'2026-01-02T00:00:00Z',deploy_log_sha256:(drift?'c':'b').repeat(64)};
 });
 const terminalHook=vi.fn();
 const options={verifyGithub,inspect,readOwners:async()=>owners,observe:async()=>({version,invocation:restarted?'2'.repeat(32):invocation,events}),terminalHook};
 const app=express().use(express.json(),createCodingMergeGateRouter({pool,historicalDeliveryOptions:options}));
 const router=express.Router();registerTaskReadRoutes(router,pool);app.use('/tasks',router);
 const read=async()=> (await request(app).get('/tasks/'+task_id).query({director_project:project_id}).expect(200)).body;
 const token=randomUUID();
 vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
 const send=(action,value)=>request(app).post('/historical-delivery/'+action).set('X-Internal-Token',token).send(value);
 const runs=async()=> (await pool.query('SELECT * FROM task_runs WHERE task_id=$1',[task_id])).rows;
 const before=await runs();
 try {
  await request(app).post('/historical-delivery/prepare').send(body).expect(401);
  await send('prepare',{...body,receipt_id:randomUUID()}).expect(400);
  await send('prepare',{...body,authority_epoch:'2025-01-01 00:00:00+00'}).expect(409);
  await pool.query("UPDATE decisions SET reason='改写' WHERE id=$1",[scope_decision_id]);
  await send('prepare',body).expect(409);
  await pool.query("UPDATE decisions SET reason='证据' WHERE id=$1",[scope_decision_id]);
  for(const patch of [{director_request_hash:'b'.repeat(64)},{director_request_id:randomUUID()},{director_coding_scope:{...serial,status:'frozen'}},{model:'other'}]){
   const old=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[task_id])).rows[0].payload;
   await pool.query('UPDATE tasks SET payload=payload||$2::jsonb WHERE id=$1',[task_id,patch]);
   await send('prepare',body).expect(409);
   await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1',[task_id,old]);
  }
  owners.runs.add(run_id);await send('prepare',body).expect(409);owners.runs.clear();
  await pool.query("INSERT INTO task_dependencies VALUES($1,'hard','pending')",[task_id]);
  await send('prepare',body).expect(409);
  await pool.query('DELETE FROM task_dependencies WHERE from_task_id=$1',[task_id]);
  stopDuringCheck=true;
  await send('prepare',body).expect(409);
  await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='owner_hold'",[authority_id]);
  stopDuringCheck=false;
  await send('prepare',body).expect(200);
  const row=await read(),proof=row.historical_delivery;
  expect(row.status).toBe('blocked');expect(row.result.ship_candidate).toBeUndefined();
  expect(proof).toMatchObject({schema_version:'historical-delivery/v1',project_id,task_id,head_sha,merge_sha,original_sha,paths,pending_criteria:[]});
  expect(proof.receipt).toBeUndefined();
  expect((await send('prepare',body).expect(200)).body.historical_delivery).toEqual(proof);
  expect(managedCiRecoveryMutationError({historical_delivery:proof})).toBeTruthy();
  expect(()=>buildTerminalUpdate(task_id,'completed',{historicalGrant:{},mergeResult:{historical_delivery:proof}})).toThrow();
  const receipt_id=randomUUID(),complete={...body,proof_id:proof.proof_id,receipt_id};
  const receipt={mode:'historical_delivery',task_id,project_id,proof_id:proof.proof_id,proof_sha256:proof.proof_sha256,
    pr_number:42,head_sha,merge_sha,director_sha:version,receipt_id,delivered_at:new Date().toISOString()};
  for(const patch of [{project_id:randomUUID()},{task_id:randomUUID()},{proof_id:randomUUID()},{proof_sha256:'0'.repeat(64)},
   {mode:'authorized_automation'},{director_sha:'0'.repeat(40)},{delivered_at:proof.prepared_at}]) {
   events=[{...receipt,...patch}];await send('complete',complete).expect(409);
  }
  events=[receipt,receipt];await send('complete',complete).expect(409);
  events=[receipt];restarted=true;await send('complete',complete).expect(409);restarted=false;
  drift=true;await send('complete',complete).expect(409);drift=false;
  await pool.query("UPDATE decisions SET status='inactive' WHERE id=$1",[delivery_decision_id]);
  await send('complete',complete).expect(409);
  await pool.query("UPDATE decisions SET status='active' WHERE id=$1",[delivery_decision_id]);
  expect((await read()).status).toBe('blocked');expect(terminalHook).not.toHaveBeenCalled();
  const concurrent=await Promise.all([send('complete',complete),send('complete',complete)]);
  expect(concurrent.map(x=>x.status).sort()).toEqual([200,409]);
  const done=await read();
  expect(done.status).toBe('completed');expect(done.result.historical_delivery).toEqual({...proof,receipt});
  expect(done.historical_delivery).toEqual(done.result.historical_delivery);
  expect(done.result.handoff).toMatchObject({task_id,verdict:'PASS',next_steps:[]});
  expect(codingPathwayMutationError(done,{handoff:{}})).toBeTruthy();
  expect(await runs()).toEqual(before);expect(terminalHook).toHaveBeenCalledTimes(1);
  expect((await pool.query('SELECT event_type FROM task_events WHERE task_id=$1',[task_id])).rows.map(x=>x.event_type).sort())
   .toEqual(['historical_delivery_completed','historical_delivery_prepared','managed_coding_exit_reconciled']);
  await send('complete',complete).expect(409);
  expect(terminalHook).toHaveBeenCalledTimes(1);
 }finally{vi.unstubAllEnvs();vi.doUnmock('../../lib/historical-decision-pins.js');}
}
