import {nativeInvestigationCapacityCases} from './helpers/native-investigation-capacity-cases.js';
import {beforeAll,afterAll,expect,test,vi} from 'vitest';
import express from 'express';
import request from 'supertest';
import {createRunReconciliationRouter} from '../../routes/run-reconciliation.js';
import {applyOwnerDecisionResolution} from '../../lib/owner-decision-resolve.js';
import {randomUUID} from 'node:crypto';
import {createIntakeTestDatabase} from '../fixtures/task-intake-db.js';
import {createNativeAgentHostFixture} from '../helpers/native-agent-host-fixture.js';
const state=vi.hoisted(()=>({pool:null}));
vi.mock('../../db.js',()=>({default:{query:(...args)=>state.pool.query(...args),connect:(...args)=>state.pool.connect(...args)}}));
import {dispatchQiumiTask} from '../../dispatcher.js';
import {triggerNativeAgent,reapNativeAgentRuns} from '../../native-agent-executor.js';
let fixture,host;
beforeAll(async()=>{
 fixture=await createIntakeTestDatabase();state.pool=fixture.pool;host=createNativeAgentHostFixture();
 for(const name of ['task_runs','workflows','task_events','device_locks','task_leases','working_memory','ops_agents','phone_registry','pending_actions','dispatch_events','action_receipts'])await state.pool.query(`CREATE TABLE ${fixture.schema}.${name} (LIKE public.${name} INCLUDING ALL)`);
});
afterAll(async()=>{host?.close();await fixture?.close();});
const read=async id=>(await state.pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
const deps=()=>({pool:state.pool,env:host.env,resolveHost:async()=>host.host,transport:host.transport});
async function poll(id){
 for(let i=0;i<80;i++){
  const task=await read(id);if(task.status!=='in_progress')return task;
  await triggerNativeAgent(task,deps());await new Promise(r=>setTimeout(r,50));
 }
 throw Error('真实native结果未落库');
}
for(const [marker,status] of [['NATIVE_DONE','completed_no_pr'],['NATIVE_FAIL','failed']])test(`实际dispatcher→PG队列→真实host进程→${status}，保完整正文且只启动一次`,async()=>{
 const id=randomUUID(),body='这是完整正文。'.repeat(700)+'\n'+marker;
 await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,'native隔离验收 '||($1::uuid)::text,'qiumi_task','queued','fixture-native','external-worker',$2)",[id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},qiumi_source:{body}}]);
 const routed=await dispatchQiumiTask(await read(id),{env:host.env});expect(routed).toMatchObject({outcome:'proceed'});
 const first=await triggerNativeAgent(await read(id),deps());expect(first.runId).toBeTruthy();
 const done=await poll(id);expect(done.status).toBe(status);
 expect(done.result.native_agent.receipt.result.child_exited).toBe(true);
 expect(done.result.receipt.text).toContain('实际fixture执行结果');
 expect(done.result.native_agent.request.prompt.endsWith(body)).toBe(true);
 const run=(await state.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[id])).rows;
 expect(run).toHaveLength(1);expect(run[0].context.source).toBe('native-agent');expect(run[0].ended_at).not.toBeNull();
 expect(host.launches().filter(x=>x.text.includes(marker))).toHaveLength(1);
});
test('实际session取消只发原run，确认原child停止才落cancelled，不重启',async()=>{
 const id=randomUUID();await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,'native取消验收','qiumi_task','queued','fixture-native','external-worker',$2)",[id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},qiumi_source:{body:'NATIVE_HANG '+id}}]);
 await dispatchQiumiTask(await read(id),{env:host.env});expect((await triggerNativeAgent(await read(id),deps())).runId).toBeTruthy();
 for(let i=0;i<40&&!host.launches().some(x=>x.text.includes(id));i++)await new Promise(r=>setTimeout(r,50));
 const original=(await read(id)).result.native_agent.request.run_id;
 const {requestNativeAgentCancellation}=await import('../../native-agent-executor.js');
 expect(await requestNativeAgentCancellation(state.pool,id)).toEqual({matched:true});
 const done=await poll(id);expect(done.status).toBe('cancelled');expect(done.result.native_agent.request.run_id).toBe(original);
 expect(done.result.native_agent.receipt.termination_scope).toBe('known_process_group');
 expect(host.launches().filter(x=>x.text.includes(id))).toHaveLength(1);
});
test('正文显式设备由真实台账定案并在native启动前实际拿锁；占用设备零启动',async()=>{
 const id=randomUUID(),holder=randomUUID(),serial='native-fixture-phone';
 await state.pool.query("INSERT INTO tasks(id,title,status) VALUES($1,$2,'in_progress')",[holder,'锁占用者 '+holder]);
 await state.pool.query("INSERT INTO phone_registry(serial,nickname,enabled,host) VALUES($1,'隔离测试手机',true,'fixture-host')",[serial]);
 await state.pool.query("INSERT INTO device_locks(device_name,device_type,locked_by,locked_at,expires_at) VALUES($1,'phone',$2,NOW(),NOW()+interval '1 hour')",[serial,holder]);
 await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,$2,'qiumi_task','queued','fixture-native','external-worker',$3)",[id,'设备准入 '+id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},resource_health_override:true,qiumi_source:{body:'【执行参数】\n设备：'+serial+'\n【执行参数结束】\nNATIVE_DEVICE '+id}}]);
 expect(await dispatchQiumiTask(await read(id),{env:host.env})).toMatchObject({outcome:'proceed'});
 const routed=await read(id);expect(routed.payload.device_serial).toBe(serial);
 expect(await triggerNativeAgent(routed,deps())).toMatchObject({success:false,reason:'native_agent_device_locked'});
 expect(host.launches().some(x=>x.text.includes('NATIVE_DEVICE'))).toBe(false);
 expect((await state.pool.query('SELECT locked_by FROM device_locks WHERE device_name=$1',[serial])).rows[0].locked_by).toBe(holder);
});
test('伪造result native绑定没有同TaskRun服务端证据，不授权inspect或取消远端会话',async()=>{
 const original=(await state.pool.query("SELECT result FROM tasks WHERE result->'native_agent' IS NOT NULL LIMIT 1")).rows[0].result.native_agent;
 const id=randomUUID(),binding=structuredClone(original);binding.request.task_id=id;binding.request.run_id=randomUUID();
 await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload,result) VALUES($1,$2,'qiumi_task','in_progress','fixture-native','external-worker',$3,$4)",[id,'伪绑定 '+id,{run_id:binding.request.run_id},{native_agent:binding}]);
 const transport=vi.fn(()=>{throw Error('没有server authority不应触达transport');});
 const result=await triggerNativeAgent(await read(id),{...deps(),transport});
 expect(result).toMatchObject({success:false,dispatchUncertain:true,reason:'native_agent_binding_unconfirmed'});
 expect(transport).not.toHaveBeenCalled();expect((await read(id)).status).toBe('in_progress');
 const {requestNativeAgentCancellation}=await import('../../native-agent-executor.js');expect(await requestNativeAgentCancellation(state.pool,id)).toEqual({matched:false});
});
test('真实设备运行停止后，独立受信review匹配原run与设备epoch才能终态并解锁',async()=>{
 const id=randomUUID(),serial='native-review-'+id;
 await state.pool.query("INSERT INTO phone_registry(serial,nickname,enabled,host) VALUES($1,$1,true,'fixture-host')",[serial]);
 await state.pool.query("INSERT INTO device_locks(device_name,device_type) VALUES($1,'phone')",[serial]);
 await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,$2,'qiumi_task','queued','fixture-native','external-worker',$3)",[id,'资源复核 '+id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},resource_health_override:true,qiumi_source:{body:'【执行参数】\n设备：'+serial+'\n【执行参数结束】\nNATIVE_REVIEW '+id}}]);
 expect(await dispatchQiumiTask(await read(id),{env:host.env})).toMatchObject({outcome:'proceed'});
 await triggerNativeAgent(await read(id),deps());const stopped=await poll(id);
 expect(stopped.status).toBe('blocked');expect(stopped.result.native_agent.needs_review).toBe(true);
 const runId=stopped.result.native_agent.request.run_id;
 const pending=(await state.pool.query("SELECT id FROM pending_actions WHERE params->>'task_id'=$1 AND status='pending_approval'",[id])).rows[0];
 expect(pending).toBeTruthy();
 await expect(applyOwnerDecisionResolution(state.pool,{taskId:id,choice:'B',by:'arbitrary-agent',via:'approve',pendingActionId:pending.id})).rejects.toMatchObject({code:'native_agent_cleanup_review_required'});
 expect((await read(id)).status).toBe('blocked');
 const devices=(await state.pool.query('SELECT device_name,xmin::text AS acquisition_version FROM device_locks WHERE locked_by=$1',[id])).rows;
 const body={task_id:id,pending_action_id:pending.id,expected_devices:devices,cleanup_confirmed:true,effects_reviewed:true,evidence:[{kind:'independent_operator_readback',ref:'fixture:owned-device-clean',detail:'隔离测试无手机动作，独立核对原进程退出与隔离设备账本'}]};
 const app=express();app.use(express.json());app.use('/runs',createRunReconciliationRouter({pool:state.pool,nativeTransport:host.transport}));
 const previous=process.env.CECELIA_INTERNAL_TOKEN;
 try{
  delete process.env.CECELIA_INTERNAL_TOKEN;
  expect((await request(app).post('/runs/'+runId+'/native-resource-reconciliation').send(body)).status).toBe(503);
  process.env.CECELIA_INTERNAL_TOKEN='isolated-operator-review-token';
  expect((await request(app).post('/runs/'+runId+'/native-resource-reconciliation').send(body)).status).toBe(401);
  const bad=await request(app).post('/runs/'+runId+'/native-resource-reconciliation').set('Authorization','Bearer isolated-operator-review-token').send({...body,expected_devices:devices.map(x=>({...x,acquisition_version:'1'}))});
  expect(bad.status,JSON.stringify(bad.body)).toBe(409);
  expect((await read(id)).status).toBe('blocked');
  const unknownApp=express();unknownApp.use(express.json());unknownApp.use('/runs',createRunReconciliationRouter({pool:state.pool,nativeTransport:async()=>({...stopped.result.native_agent.receipt,status:'unknown',launch_state:'unknown',execution_stopped:false})}));
  const unknown=await request(unknownApp).post('/runs/'+runId+'/native-resource-reconciliation').set('Authorization','Bearer isolated-operator-review-token').send(body);
  expect(unknown.status).toBe(503);expect((await read(id)).status).toBe('blocked');
  expect((await state.pool.query('SELECT locked_by FROM device_locks WHERE device_name=$1',[serial])).rows[0].locked_by).toBe(id);
  const good=await request(app).post('/runs/'+runId+'/native-resource-reconciliation').set('Authorization','Bearer isolated-operator-review-token').send(body);
  expect(good.status,JSON.stringify(good.body)).toBe(200);
  expect((await read(id)).status).toBe('completed_no_pr');
  expect((await state.pool.query('SELECT locked_by FROM device_locks WHERE device_name=$1',[serial])).rows[0].locked_by).toBeNull();
  const run=(await state.pool.query('SELECT * FROM task_runs WHERE task_id=$1',[id])).rows[0];
  expect(run.status).toBe('success');expect(run.result.native_agent_resource_settlement).toMatchObject({basis:'operator-cleanup-review',task_id:id,run_id:runId,review:{actor:'authenticated-operator'}});
  expect((await state.pool.query("SELECT count(*)::int AS n FROM task_events WHERE task_id=$1 AND event_type='native_agent_cleanup_reviewed'",[id])).rows[0].n).toBe(1);
 }finally{if(previous===undefined)delete process.env.CECELIA_INTERNAL_TOKEN;else process.env.CECELIA_INTERNAL_TOKEN=previous;}
});
test('同host不同固定账号共用宿主限1：满额queued不启动，原run取消不被闸，释放后原排队单可执行',async()=>{
 const secondHost=createNativeAgentHostFixture({accountRef:'fixture-second-account'});
 try{
 const ids=[randomUUID(),randomUUID()],local={...deps(),env:{...host.env,QIUMI_MMV_CONCURRENCY:'1'}};
 const byTask=new Map([[ids[0],local],[ids[1],{...local,env:{...secondHost.env,QIUMI_MMV_CONCURRENCY:'1'},resolveHost:async()=>secondHost.host,transport:secondHost.transport}]]);
 for(const id of ids){
  await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,$2,'qiumi_task','queued','fixture-native','external-worker',$3)",[id,'容量预约 '+id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},qiumi_source:{body:'NATIVE_HANG '+id}}]);
  expect(await dispatchQiumiTask(await read(id),{env:local.env})).toMatchObject({outcome:'proceed'});
 }
 const results=await Promise.all(ids.map(async id=>triggerNativeAgent(await read(id),byTask.get(id))));
 expect(results.filter(x=>x.nativeCapacityWait===true)).toHaveLength(1);
 const rows=await Promise.all(ids.map(read)),active=rows.find(t=>t.result?.native_agent),waiting=rows.find(t=>!t.result?.native_agent);
 expect(active).toBeTruthy();expect(waiting.status).toBe('queued');expect(waiting.claimed_by).toBeNull();
 expect((await state.pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=ANY($1::uuid[])',[ids])).rows[0].n).toBe(1);
 const {requestNativeAgentCancellation}=await import('../../native-agent-executor.js');
 expect(await requestNativeAgentCancellation(state.pool,active.id)).toEqual({matched:true});
 expect((await poll(active.id)).status).toBe('cancelled');
 const next=await triggerNativeAgent(await read(waiting.id),byTask.get(waiting.id));expect(next.runId).toBeTruthy();expect(next.nativeCapacityWait).not.toBe(true);
 expect(await requestNativeAgentCancellation(state.pool,waiting.id)).toEqual({matched:true});
 expect((await poll(waiting.id)).status).toBe('cancelled');
 expect((await state.pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=ANY($1::uuid[])',[ids])).rows[0].n).toBe(2);
 }finally{secondHost.close();}
});
test('原生host明确未启动的参数拒绝应精确归还本人设备，不留下无复核出口的资源锁',async()=>{
 const id=randomUUID(),serial='native-rejected-'+id;
 await state.pool.query("INSERT INTO phone_registry(serial,nickname,enabled,host) VALUES($1,$1,true,'fixture-host')",[serial]);
 await state.pool.query("INSERT INTO device_locks(device_name,device_type) VALUES($1,'phone')",[serial]);
 await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,$2,'qiumi_task','queued','fixture-native','external-worker',$3)",[id,'零启动归还 '+id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},resource_health_override:true,qiumi_source:{body:'【执行参数】\n设备：'+serial+'\n模型：fixture-not-permitted\n【执行参数结束】\nNATIVE_PRESTART '+id}}]);
 expect(await dispatchQiumiTask(await read(id),{env:host.env})).toMatchObject({outcome:'proceed'});
 expect(await triggerNativeAgent(await read(id),deps())).toMatchObject({success:false,nativePreflightBlocked:true});
 expect(host.launches().some(x=>x.text.includes('NATIVE_PRESTART'))).toBe(false);
 expect((await state.pool.query('SELECT locked_by FROM device_locks WHERE device_name=$1',[serial])).rows[0].locked_by).toBeNull();
 expect((await read(id)).status).toBe('blocked');
});
test('真TaskRun仍在途但Task JSON绑定丢失时不得重复建Run或启动，状态保持未知供原身份修复',async()=>{
 const id='00000adb-0000-4000-8000-000000000000';await state.pool.query("INSERT INTO tasks(id,title,task_type,status,tenant_id,executor_kind,payload) VALUES($1,$2,'qiumi_task','queued','fixture-native','external-worker',$3)",[id,'遗失控制绑定 '+id,{native_agent_content:{protocol:'notion-complete-body/v1',complete:true,empty_body:false,page_ids:['fixture-page']},qiumi_source:{body:'NATIVE_HANG '+id}}]);
 const routed=await dispatchQiumiTask(await read(id),{env:host.env});expect(routed,JSON.stringify(routed)).toMatchObject({outcome:'proceed'});
 const started=await triggerNativeAgent(await read(id),deps());expect(started.runId,JSON.stringify(started)).toBeTruthy();
 expect(started.nativeCapacityWait).not.toBe(true);expect(started.nativePreflightBlocked).not.toBe(true);
 const bound=await read(id);expect(bound.status).toBe('in_progress');expect(bound.result.native_agent.request.run_id).toBe(started.runId);
 expect((await state.pool.query('SELECT run_id FROM task_runs WHERE task_id=$1',[id])).rows).toEqual([{run_id:started.runId}]);
 let observed=started;
 for(let i=0;i<40&&(observed.status!=='running'||host.launches().filter(x=>x.text.includes(id)).length!==1);i++){await new Promise(r=>setTimeout(r,50));observed=await triggerNativeAgent(await read(id),deps());}
 expect(observed.status,JSON.stringify(observed)).toBe('running');
 expect(host.launches().filter(x=>x.text.includes(id))).toHaveLength(1);
 expect((await state.pool.query('SELECT ended_at FROM task_runs WHERE task_id=$1',[id])).rows).toEqual([{ended_at:null}]);
 const original=(await read(id)).result.native_agent;
 await state.pool.query("UPDATE tasks SET result=result-'native_agent' WHERE id=$1",[id]);
 expect(await triggerNativeAgent(await read(id),deps())).toMatchObject({success:false,dispatchUncertain:true,reason:'native_agent_binding_unconfirmed'});
 expect((await read(id)).status).toBe('in_progress');
 expect((await state.pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[id])).rows[0].n).toBe(1);
 // 只恢复本人隔离夹具保存的真身，才能按原run停止；不是生产修复入口。
 await state.pool.query("UPDATE tasks SET result=jsonb_set(result,'{native_agent}',$2::jsonb,true) WHERE id=$1",[id,original]);
 const {requestNativeAgentCancellation}=await import('../../native-agent-executor.js');await requestNativeAgentCancellation(state.pool,id);expect((await poll(id)).status).toBe('cancelled');
});

async function createResearch(){
 const {createRoutedTask}=await import('../../work-routing-store.js');
 const {trustedCodingInvestigation,investigationRevision}=await import('../../lib/coding-investigation-contract.js');
 const {createHash}=await import('node:crypto');
 const original_input='修复 CI 后 PR 收尾 '+randomUUID();
 const origin={original_input,repo:'ci-templates',source_repo:'perfectuser21/ci-templates',base_ref:'refs/heads/main',base_sha:'a'.repeat(40),
   change_kind:'bugfix',source_revision:investigationRevision,goal_id:null,project_id:null};
 const key='coding-investigation:'+createHash('sha256').update(original_input).digest('hex');
 const {task}=await createRoutedTask(state.pool,{source:'conversation',source_id:key,title:original_input,requested_task_type:'research',
   declared_domain:'research',mutation_intent:'read_only',metadata:{coding_investigation:origin}},null,{[trustedCodingInvestigation]:origin});
 return {task,origin,key};
}

test('原调查收据在 PG 中绑定一次只读 run，领取重放读取相同输出，缺产品信息留在原单',async()=>{
 const {task,origin,key}=await createResearch();
 const hosts=[];let first;
 const services={...deps(),collectMaterials:async()=>({...origin,files:[],method:[]}),
   transport:async(h,r)=>{
     hosts.push(r.action);
     if(r.action==='start'){first=r;throw Error('transport acknowledgement lost');}
     const frozen={source_digest:h.bundle_sha256,config_digest:'a'.repeat(64),profile_digest:'a'.repeat(64),command_digest:'a'.repeat(64),
       skills_digest:'a'.repeat(64),auth_identity_sha256:'a'.repeat(64),stdin_digest:first.input_digest,codex_config_sha256:'a'.repeat(64),
       permissions_digest:'a'.repeat(64),codex_config_present:false,access:first.access};
     const final_text=JSON.stringify({decision:'clarify',question:'请确认该项目是否应当自动合并。'});
     return {...first,actual_cli_model:'fixture-model',frozen,status:'completed',execution_stopped:true,launch_state:'stopped',summary:'调查结束',
       result:{child_exited:true,exit_code:0,final_text,stdout:[{type:'thread.started'},{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text:final_text}},
         {type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n')}};
   }};
 const start=await triggerNativeAgent(task,services);
 expect(start,JSON.stringify(start)).toMatchObject({dispatchUncertain:true});
 const observed=await triggerNativeAgent(await read(task.id),services);
 expect(observed,JSON.stringify(observed)).toMatchObject({success:true,runId:start.runId});
 const settled=await read(task.id);
 expect(settled).toMatchObject({status:'completed',payload:{run_id:start.runId},
   result:{handoff:{verdict:'NEEDS_INPUT',next_steps:[]},native_agent:{investigation:{origin,source_id:key}}}});
 expect(hosts).toEqual(['start','inspect']);
 expect((await state.pool.query('SELECT run_id,status FROM task_runs WHERE task_id=$1',[task.id])).rows)
   .toEqual([{run_id:start.runId,status:'success'}]);
 expect((await state.pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[task.id])).rows).toEqual([]);
});


async function rejectResearch(error='native_agent_auth_identity_mismatch') {
 const {task, origin, key}=await createResearch();
 const services={...deps(), collectMaterials:async()=>({...origin,files:[],method:[]}),
   transport:async(_host,r)=>({...r,status:'rejected',launch_state:'not_started',execution_stopped:true,
     ...(error?{error}:{})})};
 const rejected=await triggerNativeAgent(task,services);
 expect(rejected).toMatchObject({nativePreflightBlocked:true,execution_state:'not_started'});
 return {task,origin,key,services,rejected};
}

test('正式解除已证实未启动的只读调查可在同一原单重新预约，保留旧回执，并发解除只生效一次',async()=>{
 const {task,origin,key,services,rejected}=await rejectResearch();
 const {registerTaskQuarantineRoutes}=await import('../../routes/tasks-quarantine.js');
 const app=express(), router=express.Router();registerTaskQuarantineRoutes(router);app.use('/api/brain',router);
 const before=await read(task.id);
 const path='/api/brain/tasks/'+task.id+'/unblock';
 const concurrent=await Promise.all([request(app).post(path),request(app).post(path)]);
 expect(concurrent.map(r=>r.status).sort()).toEqual([200,400]);
 const queued=await read(task.id);
 expect(queued.status).toBe('queued');
 expect(queued.result.native_agent).toBeUndefined();
 expect(queued.payload.run_id).toBeUndefined();
 const prior=(await state.pool.query('SELECT status,ended_at,result,context FROM task_runs WHERE task_id=$1 AND run_id=$2',[task.id,rejected.runId])).rows[0];
 expect(prior).toMatchObject({status:'failed',context:{native_agent:{investigation:{origin,source_id:key}}},
   result:{native_agent_resource_settlement:{basis:'not-started'},native_agent_preflight_receipt:before.result.native_agent.receipt}});
 expect(prior.ended_at).toBeTruthy();
 const starts=[];
 const retry={...services,transport:async(_h,r)=>{starts.push(r);throw Error('test acknowledgement lost');}};
 const issued=await triggerNativeAgent(queued,retry);
 expect(issued).toMatchObject({dispatchUncertain:true});
 await triggerNativeAgent(await read(task.id),retry);
 expect(starts.map(r=>r.action)).toEqual(['start','inspect']);
 expect(starts[0].run_id).not.toBe(rejected.runId);
 expect((await read(task.id)).result.native_agent.investigation).toMatchObject({origin,source_id:key,receipt_id:before.result.native_agent.investigation.receipt_id});
 expect((await state.pool.query('SELECT count(*)::int AS n FROM task_runs WHERE task_id=$1',[task.id])).rows[0].n).toBe(2);
 expect((await state.pool.query('SELECT count(*)::int AS n FROM tasks WHERE parent_task_id=$1',[task.id])).rows[0].n).toBe(0);
});

test.each(['未结算','已启动','来源更换','已交付','另有运行','占用设备'])('调查预检重试拒绝不满足原单证明：%s',async fault=>{
 const {task,rejected}=await rejectResearch();
 const {unblockTask}=await import('../../task-updater.js');
 const {id}=task;
 switch(fault) {
 case '未结算': await state.pool.query("UPDATE task_runs SET result=result-'native_agent_resource_settlement' WHERE run_id=$1",[rejected.runId]);break;
 case '已启动': await state.pool.query("UPDATE task_runs SET status='success' WHERE run_id=$1",[rejected.runId]);break;
 case '来源更换': await state.pool.query("UPDATE tasks SET result=jsonb_set(result,'{native_agent,investigation,receipt_id}',to_jsonb($2::text)) WHERE id=$1",[id,randomUUID()]);break;
 case '已交付': await state.pool.query("INSERT INTO tasks(title,task_type,status,parent_task_id) VALUES('独立验收','codex_dev','queued',$1)",[id]);break;
 case '另有运行': await state.pool.query("INSERT INTO task_runs(task_id,run_id,context) VALUES($1,$2,$3)",[id,randomUUID(),{source:'external-worker'}]);break;
 case '占用设备': await state.pool.query("INSERT INTO device_locks(device_name,locked_by) VALUES($1,$2)",[randomUUID(),id]);break;
 }
 expect((await unblockTask(id)).success).toBe(false);
 const after=await read(id);
 expect(after).toMatchObject({status:'blocked',blocked_reason:'native_agent_preflight_rejected',result:{native_agent:{request:{run_id:rejected.runId}}}});
});


test('只读预检返回协议默认拒绝原因时仍可从真实未启动结算恢复',async()=>{
 const {task}=await rejectResearch(null);
 const {unblockTask}=await import('../../task-updater.js');
 expect(await unblockTask(task.id)).toMatchObject({success:true,task:{status:'queued'}});
});

test('正式只读服务尚未安装当前发行时原调查留在队列，未预约任何 run',async()=>{
 const {task}=await createResearch();
 const resolveHost=vi.fn(async(_env,options)=>{
  expect(options.investigation).toBe(true);
  throw Error('native_agent_investigation_service_unavailable');
 });
 const result=await triggerNativeAgent(await read(task.id),{...deps(),resolveHost});
 expect(result).toMatchObject({wait:true,taskStateHandled:true,execution_state:'not_started',reason:'native_agent_investigation_service_unavailable'});
 expect((await read(task.id)).status).toBe('queued');
 expect(resolveHost).toHaveBeenCalledTimes(1);
 expect((await state.pool.query('SELECT count(*)::int n FROM task_runs WHERE task_id=$1',[task.id])).rows[0].n).toBe(0);
});


async function interruptedInvestigation(status) {
 const {task,origin}=await createResearch();
 const {id}=task, oldRun=randomUUID();
 await state.pool.query(`INSERT INTO task_runs(task_id,run_id,status,started_at,ended_at)
   VALUES($1,$2,'failed',NOW()-interval '2 hours',NOW()-interval '1 hour')`,[id,oldRun]);
 const services={pool:state.pool,env:{QIUMI_MMV_CONCURRENCY:'100'},
   collectMaterials:async()=>({...origin,files:[],method:[]}),
   resolveHost:async()=>({machine_id:'us-mac-m4',transport:'fleet-investigation/v1',bundle_sha256:'a'.repeat(64)}),
   transport:async()=>{throw Error('native_agent_transport_unconfirmed');}};
 const started=await triggerNativeAgent(task,services);
 expect(started).toMatchObject({dispatchUncertain:true});
 const binding=(await read(id)).result.native_agent;
 await state.pool.query(`UPDATE tasks SET status=$2, error_message=$3, updated_at=NOW(),
   payload=payload||$4::jsonb WHERE id=$1`,[id,status,status==='failed'?'native_agent_control_owned':'requeued after brain restart',
   {watchdog_retry_count:1,current_run_id:randomUUID()}]);
 if(status==='failed')await state.pool.query("INSERT INTO dispatch_events(task_id,event_type,reason) VALUES($1,'failed_dispatch','dispatch_exception')",[id]);
 const sent=[];
 const reap=async(now=binding.request.deadline_ms+1,reply)=>reapNativeAgentRuns(state.pool,{...services,now:()=>now,
   transport:async(host,operation)=>{
     if(operation.task_id===id){
       sent.push({host,operation});
       if(reply)return reply(operation);
     }
     throw Error('native_agent_transport_unconfirmed');
   }});
 return {id,binding,oldRun,sent,reap};
}

test.each(['failed','queued'])('启动误结算的 %s 调查由原生回收器按原运行核验',async status=>{
 const {id,binding,oldRun,sent,reap}=await interruptedInvestigation(status);
 await reap(binding.request.deadline_ms-1);
 expect(await read(id)).toMatchObject({status});
 expect(sent).toHaveLength(0);
 await reap();
 expect(await read(id)).toMatchObject({status:'in_progress',error_message:null,result:{native_agent:binding}});
 expect(sent).toHaveLength(1);
 expect(sent[0]).toMatchObject({host:binding.host,operation:{action:'inspect',run_id:binding.request.run_id,request_nonce:binding.request.request_nonce}});
 await reap();
 expect(sent.map(entry=>entry.operation.action)).toEqual(['inspect','inspect']);
 const runs=await state.pool.query('SELECT run_id,status FROM task_runs WHERE task_id=$1 ORDER BY started_at',[id]);
 expect(runs.rows).toEqual([{run_id:oldRun,status:'failed'},{run_id:binding.request.run_id,status:'running'}]);
 expect((await state.pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[id])).rows).toEqual([]);

});

const disqualifyingEvidence={
 '派发异常记录缺失':"DELETE FROM dispatch_events WHERE task_id=$1",
 '久后的无关异常':"UPDATE dispatch_events SET created_at=created_at+interval '1 month' WHERE task_id=$1",
 '原运行有待办':"INSERT INTO pending_actions(action_type,params) SELECT 'owner_decision',jsonb_build_object('run_id',payload->>'run_id') FROM tasks WHERE id=$1",
 '后续人工终态':"UPDATE tasks SET status_history=jsonb_build_array(jsonb_build_object('to','failed','source','engine')) WHERE id=$1",
 '来源收据不符':"UPDATE tasks SET payload=jsonb_set(payload,'{routing_receipt_id}',to_jsonb(gen_random_uuid()::text)) WHERE id=$1",
 '已有人认领':"UPDATE tasks SET claimed_by='owner' WHERE id=$1",
 '不同类型':"UPDATE tasks SET task_type='qiumi_task' WHERE id=$1",
 '新运行已结束':"INSERT INTO task_runs(task_id,run_id,status,ended_at) VALUES($1,gen_random_uuid()::text,'success',NOW())",
 '另有活动运行':"INSERT INTO task_runs(task_id,run_id) VALUES($1,gen_random_uuid()::text)",
 '已交子单':"INSERT INTO tasks(title,parent_task_id) VALUES('开发子单',$1)",
 '已占设备':"INSERT INTO device_locks(device_name,locked_by) VALUES(gen_random_uuid()::text,$1)",
 '外部效果回执':"INSERT INTO action_receipts(action_id,kind) VALUES($1,'deploy')",
 '运行已收到回执':"UPDATE tasks SET result=jsonb_set(result,'{native_agent,receipt}','{}') WHERE id=$1",
 '冻结正文已改':"UPDATE tasks SET result=jsonb_set(result,'{native_agent,request,prompt}',to_jsonb('changed'::text)) WHERE id=$1",
 '只读能力已改':"UPDATE tasks SET result=result#-'{native_agent,request,access}' WHERE id=$1",
};
test.each(Object.entries(disqualifyingEvidence))('启动误结算缺少独占证据时保留原状：%s',async(_name,statement)=>{
 const {id,sent,reap}=await interruptedInvestigation('failed');
 await state.pool.query(statement,[id]);
 const before=await read(id);
 await reap();
 expect(sent).toHaveLength(0);
 expect(await read(id)).toEqual(before);
});


test('启动误结算归还后由原宿主回执结算过期请求，只终结原运行',async()=>{
 const {id,binding,oldRun,sent,reap}=await interruptedInvestigation('failed');
 await reap(binding.request.deadline_ms+1,operation=>operation.action==='inspect'
   ? {...operation,error:'native_agent_run_not_found',status:'unknown',launch_state:'unknown',execution_stopped:false}
   : {...operation,error:'native_agent_deadline_invalid',status:'rejected',launch_state:'not_started',execution_stopped:true});
 expect(sent.map(row=>row.operation.action)).toEqual(['inspect','start']);
 expect(sent[1]).toEqual({host:binding.host,operation:binding.request});
 expect(await read(id)).toMatchObject({status:'blocked',blocked_reason:'native_agent_preflight_rejected',
   error_message:'native_agent_deadline_invalid',result:{native_agent:{request:binding.request}}});
 const runs=(await state.pool.query('SELECT run_id,status,result FROM task_runs WHERE task_id=$1 ORDER BY started_at',[id])).rows;
 expect(runs).toEqual([{run_id:oldRun,status:'failed',result:{}},
   {run_id:binding.request.run_id,status:'failed',result:expect.objectContaining({native_agent_resource_settlement:expect.objectContaining({basis:'not-started'})})}]);
 await reap();
 expect(sent).toHaveLength(2);
 expect((await state.pool.query("SELECT payload FROM task_events WHERE task_id=$1 AND event_type='native_agent_startup_recovered'",[id])).rows)
   .toEqual([{payload:{run_id:binding.request.run_id,previous_status:'failed',previous_error:'native_agent_control_owned'}}]);
});

async function retainedInvestigation() {
 const row=await interruptedInvestigation('failed'), {id,binding,oldRun}=row;
 const pool=state.pool;
 const run=binding.request.run_id;
 // 将已预约的隔离夹具回拨到两小时前，保留原始身份，最后一次续留走正式租约收割器。
 const epoch=Date.now()-2*3600_000;
 const issued=new Date(epoch-60_000);
 await pool.query("UPDATE task_runs SET started_at=$2::timestamptz-interval '1 second' WHERE run_id=$1",[run,issued]);
 await pool.query("UPDATE task_runs SET started_at=$2::timestamptz-interval '2 hours',ended_at=$2::timestamptz-interval '1 hour' WHERE run_id=$1",[oldRun,issued]);
 binding.request.deadline_ms=issued.getTime()+binding.request.timeout_ms;
 binding.dispatch_issued_at=issued.toISOString();
 await pool.query("UPDATE tasks SET result=jsonb_build_object('native_agent',$2::jsonb),updated_at=$3::timestamptz WHERE id=$1",[id,binding,new Date(epoch+1000)]);
 await pool.query("UPDATE dispatch_events SET created_at=$2 WHERE task_id=$1",[id,new Date(epoch+1001)]);
 await pool.query("UPDATE task_events SET created_at=$2,payload=payload||'{\"action\":\"inspect\"}' WHERE task_id=$1",[id,new Date(epoch+100)]);
 await pool.query(`UPDATE task_leases SET claimed_at=$2,extend_count=4,
   lease_until=$2::timestamptz+interval '108 minutes' WHERE task_id=$1`,[id,new Date(epoch)]);
 await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
   SELECT $1,'native_agent_lease_retained_unsettled','{"source":"brain"}',
     $2::timestamptz+(45+n*16)*interval '1 minute'+interval '100 milliseconds' FROM generate_series(0,3) n`,[id,new Date(epoch)]);
 const {reapExpiredLeases}=await import('../../lib/task-lease.js');
 await reapExpiredLeases(pool);
 expect((await pool.query("SELECT extend_count FROM task_leases WHERE task_id=$1",[id])).rows[0].extend_count).toBe(5);
 expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='native_agent_lease_retained_unsettled'",[id])).rows[0].n).toBe(5);
 return row;
}

test('同代五条租约续留经原生观察归还同一运行，租约写入期间留待下一轮',async()=>{
 const {id,binding,sent,reap}=await retainedInvestigation();
 const locker=await state.pool.connect();
 try{
   await locker.query('BEGIN');
   await locker.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[id]);
   await reap();
   expect((await read(id)).status).toBe('failed');
 }finally{await locker.query('ROLLBACK');locker.release();}
 // 租约事务先提交，末条官方事件后写；这段间隙不应消费恢复。
 const {rows:[last]}=await state.pool.query(`DELETE FROM task_events WHERE id=(SELECT id FROM task_events
   WHERE task_id=$1 AND event_type='native_agent_lease_retained_unsettled' ORDER BY created_at DESC LIMIT 1)
   RETURNING event_type,payload,created_at::text AS recorded`,[id]);
 await reap();
 expect((await read(id)).status).toBe('failed');
 await state.pool.query('INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,$2,$3,$4)',[id,last.event_type,last.payload,last.recorded]);
 await Promise.all([reap(),reap()]);
 expect((await read(id)).status).toBe('in_progress');
 expect(sent.length).toBeGreaterThan(0);
 for(const {operation} of sent)expect(operation).toMatchObject({action:'inspect',run_id:binding.request.run_id});
 expect((await state.pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='native_agent_startup_recovered'",[id])).rows[0].n).toBe(1);
 expect((await state.pool.query('SELECT run_id FROM task_runs WHERE task_id=$1 AND ended_at IS NULL',[id])).rows).toEqual([{run_id:binding.request.run_id}]);
});

const leaseConflicts={
 '无租约':"DELETE FROM task_leases WHERE task_id=$1",
 '换成人工认领':"UPDATE task_leases SET source='claim',claimer='operator' WHERE task_id=$1",
 '续留后已释放':"UPDATE task_leases SET released_at=NOW() WHERE task_id=$1",
 '换代后无原运行观察':"UPDATE task_leases SET claimed_at=claimed_at+interval '500 milliseconds' WHERE task_id=$1",
 '新租约冒用首次预约观察':"UPDATE task_events SET payload=payload||'{\"action\":\"start\"}' WHERE task_id=$1 AND event_type='native_agent_observation_unknown'",
 '归属早于原运行':"UPDATE task_leases SET claimed_at=claimed_at-interval '1 hour' WHERE task_id=$1",
 '同代计数缺失':"UPDATE task_leases SET extend_count=extend_count-1 WHERE task_id=$1",
 '续留尚未记事件':"UPDATE task_leases SET extend_count=extend_count+1 WHERE task_id=$1",
 '冒用相同事件名':"UPDATE task_events SET payload=payload||'{\"actor\":\"manual\"}' WHERE task_id=$1 AND event_type='native_agent_lease_retained_unsettled'",
 '重复的续留时刻':"UPDATE task_events SET created_at=(SELECT max(created_at) FROM task_events WHERE task_id=$1) WHERE task_id=$1 AND event_type='native_agent_lease_retained_unsettled'",
 '原运行另有取消观察':`INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,
   payload||'{"action":"cancel"}' FROM task_events WHERE task_id=$1 AND event_type='native_agent_observation_unknown'`,
 '原运行报告不同错误':`INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,
   payload||'{"reason":"native_agent_receipt_identity"}' FROM task_events WHERE task_id=$1 AND event_type='native_agent_observation_unknown'`,
 '原观察附带人工处置':`INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,
   payload||'{"actor":"operator"}' FROM task_events WHERE task_id=$1 AND event_type='native_agent_observation_unknown'`,
 '外部来源事件':"INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'lease_extended_alive','{\"source\":\"brain\"}')",
 '已有人工终态':"UPDATE tasks SET status_history=jsonb_build_array(jsonb_build_object('to','failed','source','engine')) WHERE id=$1",
};
test.each(Object.entries(leaseConflicts))('存在冲突的租约续留保留原状：%s',async(_name,sql)=>{
 const {id,sent,reap}=await retainedInvestigation();
 await state.pool.query(sql,[id]);
 await reap();
 expect((await read(id)).status).toBe('failed');
 expect(sent).toHaveLength(0);
});

nativeInvestigationCapacityCases(state,createResearch,read);
