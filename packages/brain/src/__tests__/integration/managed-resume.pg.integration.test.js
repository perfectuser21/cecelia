import { randomUUID } from 'node:crypto';
import { seedNoChange } from '../helpers/no-change-seed.js';
import pg from 'pg';
import { beforeAll,afterAll,it,expect } from 'vitest';
import { activateManagedResume } from '../../lib/managed-resume.js';
import { claimDispatchCandidate } from '../../lib/project-dispatch.js';

const schema='resume_'+randomUUID().replaceAll('-','');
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
  blocked_detail jsonb,error_message text,updated_at timestamptz,completed_at timestamptz,started_at timestamptz);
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
async function fixture(){
 const data=await seedNoChange(pool),{input,identity}=data;
 await pool.query("UPDATE tasks SET result=NULL WHERE id=$1",[input.task_id]);
 const evidence=(name)=>({actor:input.authority_claimer,evidence:name,evidence_sha256:'c'.repeat(64)});
 const w={...evidence('workspace'),repo:identity.repo,branch:identity.branch,head:'a'.repeat(40),clean:true,path:'/isolated/worktree'};
 const l={...evidence('lineage'),task_id:input.task_id,run_id:input.run_id,claimer:input.claimer,claim_epoch:input.claim_epoch,verified:true};
 input.report=JSON.stringify({schema_version:'managed-resume-review/v1',task_id:input.task_id,run_id:input.run_id,claimer:input.claimer,
 claim_epoch:input.claim_epoch,approved_by:input.authority_claimer,verdict:'PASS',workspace_inspection:w,lineage_inspection:l,
 evidence_review:{actor:input.authority_claimer,result:'PASS',method:'sha256',entries:[w,l].map(x=>({ref:x.evidence,sha256:x.evidence_sha256,verified:true}))}});
 const options={readRemote:async x=>({...x,branch_present:false}),readOwners:async()=>({ok:true,ids:new Set(),runs:new Set()}),
 inspect:async()=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1,signal:null})};
 return {...data,options};
}
it('激活保留原运行，真实调度认领只能成功一次',async()=>{
 const {input,options}=await fixture();
 expect(await activateManagedResume({pool,input},options)).toEqual({status:'activated'});
 expect(await activateManagedResume({pool,input},options)).toEqual({status:'activated',replay:true});
 const row=(await pool.query('SELECT * FROM tasks WHERE id=$1',[input.task_id])).rows[0];
 expect(row.status).toBe('queued');expect(row.payload.current_run_id).toBeUndefined();expect(row.claimed_by).toBeNull();
 expect((await pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[input.task_id])).rows[0].n).toBe(1);
 const [a,b]=await Promise.all([claimDispatchCandidate(pool,row,'scheduler-a'),claimDispatchCandidate(pool,row,'scheduler-b')]);
 expect(a.rowCount+b.rowCount).toBe(1);
});
async function secondExit(data) {
 const {input,identity}=data;
 await activateManagedResume({pool,input},data.options);
 const run_id=randomUUID(),claimer='second-worker';
 const row=(await pool.query(`UPDATE tasks SET status='blocked',executor_kind='external-worker',claimed_by=$2,
  claimed_at=now()-interval '5 minutes',blocked_reason='managed_coding_worker_exited',
  payload=payload||jsonb_build_object('current_run_id',$3::text) WHERE id=$1 RETURNING claimed_at::text AS epoch`,
 [input.task_id,claimer,run_id])).rows[0];
 const nextIdentity={...identity,run_id,account_id:'team2'};
 const exit={...nextIdentity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:2,signal:null,
  claimed_by:claimer,claimed_at:row.epoch,retry_safe:false,observed_at:new Date().toISOString()};
 await pool.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at,error_message,context,result)
  VALUES($1,$2,'failed',now()-interval '4 minutes',now()-interval '3 minutes','managed_coding_worker_exited',$3,$4)`,
 [input.task_id,run_id,{coding_launch:{...nextIdentity,schema_version:'fleet-coding-start/v1',status:'accepted'}},{exit_code:2,managed_coding_exit:exit}]);
 await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[input.task_id,exit]);
 const report=JSON.parse(input.report);report.run_id=run_id;report.claimer=claimer;report.claim_epoch=row.epoch;
 Object.assign(report.lineage_inspection,{run_id,claimer,claim_epoch:row.epoch});
 const next={...input,run_id,claimer,claim_epoch:row.epoch,report:JSON.stringify(report)};
 data.options.inspect=async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:identity.run_id===run_id?2:1,signal:null});
 return next;
}
it('连续退出逐次激活并保留历史，旧请求重放不改变新运行',async()=>{
 const data=await fixture(),next=await secondExit(data);
 expect(await activateManagedResume({pool,input:data.input},data.options)).toEqual({status:'activated',replay:true});
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[next.task_id])).rows[0].status).toBe('blocked');
 expect(await activateManagedResume({pool,input:next},data.options)).toEqual({status:'activated'});
 expect(await activateManagedResume({pool,input:next},data.options)).toEqual({status:'activated',replay:true});
 expect((await pool.query('SELECT count(*)::int n FROM task_runs WHERE task_id=$1',[next.task_id])).rows[0].n).toBe(2);
 expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[next.task_id])).rows[0].n).toBe(2);
});
it.each(['identity','exit','event','duplicate_event','artifact','overlap','callback','runtime','signed_exit','changed_request'])('第二次激活拒绝异常历史 %s',async kind=>{
 const data=await fixture(),next=await secondExit(data),old=data.input.run_id;
 if(kind==='identity')await pool.query("UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,account_id}',to_jsonb('team3'::text)) WHERE run_id=$1",[old]);
 if(kind==='exit')await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,exit_code}','9') WHERE run_id=$1",[old]);
 if(kind==='event')await pool.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$2",[next.task_id,old]);
 if(kind==='duplicate_event')await pool.query("INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,payload FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$2",[next.task_id,old]);
 if(kind==='artifact')await pool.query("UPDATE task_runs SET result=result||'{\"artifacts\":[\"x\"]}' WHERE run_id=$1",[old]);
 if(kind==='overlap')await pool.query("UPDATE task_runs SET ended_at=now()-interval '2 minutes' WHERE run_id=$1",[old]);
 if(kind==='callback')await pool.query('INSERT INTO callback_queue(run_id) VALUES($1)',[old]);
 if(kind==='runtime')data.options.readOwners=async()=>({ok:true,ids:new Set(),runs:new Set([old])});
 if(kind==='signed_exit'){const inspect=data.options.inspect;data.options.inspect=async identity=>identity.run_id===old?{...await inspect(identity),exit_code:9}:inspect(identity);}
 if(kind==='changed_request'){await expect(activateManagedResume({pool,input:{...data.input,report:data.input.report+' '}},data.options)).rejects.toBeTruthy();return;}
 await expect(activateManagedResume({pool,input:next},data.options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[next.task_id])).rows[0].status).toBe('blocked');
});
it('拒绝历史认领代次仅差一微秒',async()=>{
 const data=await fixture(),input=data.input;
 const epoch=(await pool.query(`UPDATE tasks SET claimed_at=date_trunc('second',claimed_at)+interval '123456 microseconds'
  WHERE id=$1 RETURNING claimed_at::text AS epoch`,[input.task_id])).rows[0].epoch;
 input.claim_epoch=epoch;
 const report=JSON.parse(input.report);report.claim_epoch=epoch;report.lineage_inspection.claim_epoch=epoch;input.report=JSON.stringify(report);
 await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,claimed_at}',to_jsonb($2::text)) WHERE run_id=$1",[input.run_id,epoch]);
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claimed_at}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled'",[input.task_id,epoch]);
 const next=await secondExit(data);
 const shifted=(await pool.query("SELECT ($1::timestamptz+interval '1 microsecond')::text AS epoch",[epoch])).rows[0].epoch;
 const altered=JSON.parse(input.report);altered.claim_epoch=shifted;altered.lineage_inspection.claim_epoch=shifted;
 await pool.query(`UPDATE task_events SET payload=jsonb_set(jsonb_set(payload,'{claim_epoch}',to_jsonb($2::text)),
  '{report}',to_jsonb($3::text)) WHERE task_id=$1 AND event_type='managed_resume_activated'`,[input.task_id,shifted,JSON.stringify(altered)]);
 await expect(activateManagedResume({pool,input:next},data.options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
});
it.each(['overlap','claim'])('历史时间精确到微秒：拒绝 %s',async kind=>{
 const {readResumeHistory}=await import('../../lib/managed-resume-history.js');
 const data=await fixture(),next=await secondExit(data),old=data.input.run_id;
 if(kind==='overlap') {
  await pool.query(`UPDATE task_runs SET started_at=date_trunc('second',started_at)+interval '123456 microseconds' WHERE run_id=$1`,[next.run_id]);
  await pool.query(`UPDATE task_runs SET ended_at=(SELECT started_at+interval '1 microsecond' FROM task_runs WHERE run_id=$2) WHERE run_id=$1`,[old,next.run_id]);
 } else {
  const epoch=(await pool.query(`UPDATE task_runs SET started_at=date_trunc('second',started_at)+interval '123456 microseconds'
   WHERE run_id=$1 RETURNING (started_at+interval '1 microsecond')::text AS epoch`,[next.run_id])).rows[0].epoch;
  await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,claimed_at}',to_jsonb($2::text)) WHERE run_id=$1",[next.run_id,epoch]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claimed_at}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$3",[next.task_id,epoch,next.run_id]);
 }
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[next.task_id])).rows[0];
 await expect(readResumeHistory(pool,task,next.run_id)).rejects.toBeTruthy();
});
it('历史认领早于启动一微秒时保留有效顺序',async()=>{
 const {readResumeHistory}=await import('../../lib/managed-resume-history.js');
 const data=await fixture(),next=await secondExit(data);
 const epoch=(await pool.query(`UPDATE task_runs SET started_at=date_trunc('second',started_at)+interval '123456 microseconds'
  WHERE run_id=$1 RETURNING (started_at-interval '1 microsecond')::text AS epoch`,[next.run_id])).rows[0].epoch;
 await pool.query("UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,claimed_at}',to_jsonb($2::text)) WHERE run_id=$1",[next.run_id,epoch]);
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{claimed_at}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled' AND payload->>'run_id'=$3",[next.task_id,epoch,next.run_id]);
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[next.task_id])).rows[0];
 await expect(readResumeHistory(pool,task,next.run_id)).resolves.toHaveLength(2);
});
it.each(['valid','actor','evidence','epoch'])('带选路的新运行读取旧空激活报告：%s',async kind=>{
 const {readResumeHistory,verifyResumeActivation}=await import('../../lib/managed-resume-history.js');
 const data=await fixture(),next=await secondExit(data);
 await pool.query("UPDATE tasks SET result=jsonb_build_object('coding_pathway_selection',jsonb_build_object('actor',$2::text)) WHERE id=$1",[next.task_id,next.claimer]);
 if(kind!=='valid') {
  const row=(await pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[next.task_id])).rows[0];
  const activation=row.payload,report=JSON.parse(activation.report);
  if(kind==='actor')report.approved_by='other';
  if(kind==='evidence')report.evidence_review.entries=[];
  if(kind==='epoch')activation.claim_epoch=(await pool.query("SELECT ($1::timestamptz+interval '1 microsecond')::text AS epoch",[activation.claim_epoch])).rows[0].epoch;
  activation.report=JSON.stringify(report);
  await pool.query("UPDATE task_events SET payload=$2 WHERE task_id=$1 AND event_type='managed_resume_activated'",[next.task_id,activation]);
 }
 const task=(await pool.query('SELECT * FROM tasks WHERE id=$1',[next.task_id])).rows[0];
 const verify=async()=>{const history=await readResumeHistory(pool,task,next.run_id);
  for(const entry of history)if(entry.activation)await verifyResumeActivation(pool,task,entry);};
 if(kind==='valid')await expect(verify()).resolves.toBeUndefined();
 else await expect(verify()).rejects.toBeTruthy();
});
it('每条历史退出均双次复验，第二次激活并发最多生效一次',async()=>{
 const data=await fixture(),next=await secondExit(data),calls=[];
 const inspect=data.options.inspect;data.options.inspect=async identity=>{calls.push(identity.run_id);return inspect(identity);};
 const results=await Promise.allSettled([activateManagedResume({pool,input:next},data.options),activateManagedResume({pool,input:next},data.options)]);
 expect(results.some(x=>x.status==='fulfilled')).toBe(true);
 expect(calls.filter(x=>x===data.input.run_id).length).toBeGreaterThanOrEqual(2);
 expect(calls.filter(x=>x===next.run_id).length).toBeGreaterThanOrEqual(2);
 expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated' AND payload->>'run_id'=$2",[next.task_id,next.run_id])).rows[0].n).toBe(1);
});
it.each(['history','callback','stop','lease'])('远端核验期间出现 %s 则禁止激活',async kind=>{
 const data=await fixture(),next=await secondExit(data);let changed=false;
 data.options.readRemote=async value=>{
  if(!changed){changed=true;
   if(kind==='history')await pool.query("UPDATE task_runs SET result=result||'{\"artifacts\":[\"late\"]}' WHERE run_id=$1",[data.input.run_id]);
   if(kind==='callback')await pool.query('INSERT INTO callback_queue(run_id) VALUES($1)',[data.input.run_id]);
   if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[next.task_id]);
   if(kind==='lease')await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()+interval '1 hour')",[next.task_id,next.claimer,next.claim_epoch]);
  }
  return {...value,branch_present:false};
 };
 await expect(activateManagedResume({pool,input:next},data.options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[next.task_id])).rows[0].status).toBe('blocked');
});
it.each(['selection','artifact','candidate','lease','expired','released','stop','callback','workspace','lineage','worker','remote','authority','other_run','runtime'])('拒绝不安全状态 %s',async kind=>{
 const {input,options}=await fixture();
 if(kind==='selection')await pool.query("UPDATE tasks SET result='{\"coding_pathway_selection\":{}}' WHERE id=$1",[input.task_id]);
 if(kind==='candidate')await pool.query("UPDATE tasks SET result='{\"ship_candidate\":{}}' WHERE id=$1",[input.task_id]);
 if(kind==='artifact')await pool.query("UPDATE task_runs SET result=result||'{\"artifacts\":[\"x\"]}' WHERE task_id=$1",[input.task_id]);
 if(['lease','expired','released'].includes(kind)) await pool.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until,released_at)
 VALUES($1,$2,$3,'claim',${kind==='expired'?"now()-interval '1 hour'":"now()+interval '1 hour'"},${kind==='released'?'now()':'NULL'})`,[input.task_id,input.claimer,input.claim_epoch]);
 if(kind==='stop')await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[input.task_id]);
 if(kind==='callback')await pool.query('INSERT INTO callback_queue(task_id,run_id) VALUES($1,$2)',[input.task_id,input.run_id]);
 if(kind==='workspace'||kind==='lineage'){const r=JSON.parse(input.report);if(kind==='workspace')r.workspace_inspection.clean=false;else r.lineage_inspection.verified=false;input.report=JSON.stringify(r);}
 if(kind==='worker')options.inspect=async()=>({status:'running'});
 if(kind==='remote')options.readRemote=async()=>{throw Error('remote unavailable');};
 if(kind==='authority')input.authority_claimer='other';
 if(kind==='other_run')await pool.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,$2,'running')",[input.task_id,randomUUID()]);
 if(kind==='runtime')options.readOwners=async()=>({ok:true,ids:new Set([input.task_id]),runs:new Set()});
 await expect(activateManagedResume({pool,input},options)).rejects.toBeTruthy();
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[input.task_id])).rows[0].status).toBe('blocked');
});
it('并发激活只写入一个事件',async()=>{
 const {input,options}=await fixture();
 const result=await Promise.allSettled([activateManagedResume({pool,input},options),activateManagedResume({pool,input},options)]);
 expect(result.some(x=>x.status==='fulfilled')).toBe(true);
 expect((await pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='managed_resume_activated'",[input.task_id])).rows[0].n).toBe(1);
});
it('真实内服路由要求凭据并激活原单',async()=>{
 const express=(await import('express')).default,request=(await import('supertest')).default;
 const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
 const {input,options}=await fixture(),old=process.env.CECELIA_INTERNAL_TOKEN;
 process.env.CECELIA_INTERNAL_TOKEN='test-resume-token';
 try {
  const app=express();app.use(express.json());app.use(createCodingMergeGateRouter({pool,managedResumeOptions:options}));
  expect((await request(app).post('/managed-exit/activate-resume').send(input)).status).toBe(401);
  expect((await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','wrong').send(input)).status).toBe(401);
  const reply=await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','test-resume-token').send(input);
  expect(reply.status).toBe(200);expect(reply.body.status).toBe('activated');
  const replay=await request(app).post('/managed-exit/activate-resume').set('X-Internal-Token','test-resume-token').send(input);
  expect(replay.status).toBe(200);expect(replay.body.replay).toBe(true);
 }finally{if(old===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=old;}
});
