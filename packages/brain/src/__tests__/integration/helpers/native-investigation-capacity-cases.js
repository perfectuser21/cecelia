import {createHmac,randomUUID} from 'node:crypto';
import {callManagedInvestigation} from '../../../lib/managed-investigation-transport.js';
import {expect,test} from 'vitest';
import {NATIVE_COMMON_KEYS} from '../../../lib/native-agent-protocol.js';
import {requestNativeAgentCancellation,triggerNativeAgent,reapNativeAgentRuns} from '../../../native-agent-executor.js';

const reason='native_agent_investigation_waiting_resources';
const host={machine_id:'us-mac-m4',bundle_sha256:'a'.repeat(64),transport:'fleet-investigation/v1'};
const identity=r=>({protocol:r.protocol,...Object.fromEntries(NATIVE_COMMON_KEYS.map(k=>[k,r[k]]))});
const wait=r=>({...identity(r),status:'waiting_resources',execution_state:'not_started'});
const missing=r=>({...identity(r),status:'unknown',launch_state:'unknown',execution_stopped:false,error:'native_agent_run_not_found'});
const expired=r=>({...identity(r),status:'rejected',launch_state:'not_started',execution_stopped:true,error:'native_agent_deadline_invalid'});
const running=r=>({...r,status:'running',launch_state:'running',execution_stopped:false,actual_cli_model:'fixture',
 frozen:{source_digest:host.bundle_sha256,config_digest:'b'.repeat(64),profile_digest:'b'.repeat(64),command_digest:'b'.repeat(64),
 skills_digest:'b'.repeat(64),auth_identity_sha256:'b'.repeat(64),stdin_digest:r.input_digest,codex_config_sha256:'b'.repeat(64),
 permissions_digest:'b'.repeat(64),codex_config_present:false,access:r.access}});

export function nativeInvestigationCapacityCases(state,createResearch,read) {
 async function fixture(){
  const {task,origin}=await createResearch(),calls=[];
  let now=Date.now(),respond=r=>wait(r);
  const services={pool:state.pool,env:{QIUMI_MMV_CONCURRENCY:'100'},now:()=>now,
   resolveHost:async()=>host,collectMaterials:async()=>({...origin,files:[],method:[]}),
   transport:async(h,r)=>{if(r.task_id!==task.id)throw Error('native_agent_transport_unconfirmed');
    expect(h).toEqual(host);calls.push(r);return respond(r);}};
  const run=()=>triggerNativeAgent(task,services);
  const reap=()=>reapNativeAgentRuns(state.pool,services);
  const rows=async()=> (await state.pool.query('SELECT * FROM task_runs WHERE task_id=$1 ORDER BY started_at',[task.id])).rows;
  return {task,services,run,reap,rows,calls,at:t=>{now=t;},respond:fn=>{respond=fn;}};
 }

 test('签名容量等待在 ready 阶段退回同单，到点前零预约',async()=>{
  const f=await fixture();let checks=0;
  f.services.resolveHost=async()=>{checks++;throw Error(reason);};
  expect(await f.run()).toMatchObject({wait:true,taskStateHandled:true,reason});
  const queued=await read(f.task.id);
  expect(queued.status).toBe('queued');expect(Date.parse(queued.payload.next_run_at)).toBeGreaterThan(f.services.now());
  await f.run();expect(checks).toBe(1);expect(await f.rows()).toHaveLength(0);
  f.at(Date.parse(queued.payload.next_run_at)+1);f.services.resolveHost=async()=>host;
  f.respond(r=>running(r));expect(await f.run()).toMatchObject({success:true,status:'running'});
  expect(await f.rows()).toHaveLength(1);
  const active=await read(f.task.id);expect(active.error_message).toBeNull();expect(active.payload.next_run_at).toBeUndefined();
 });

 test('签名容量等待后只重送原冻结请求，恢复时保留同一运行',async()=>{
  const f=await fixture();expect(await f.run()).toMatchObject({wait:true,taskStateHandled:true,reason});
  const [original]=f.calls,binding=(await read(f.task.id)).result.native_agent;
  expect(binding.capacity_wait.receipt).toEqual(wait(original));
  await f.reap();expect(f.calls).toHaveLength(1);
  f.at(binding.capacity_wait.retry_at_ms+1);
  f.respond(r=>r.action==='inspect'?missing(r):running(r));
  await f.reap();
  expect(f.calls.map(r=>r.action)).toEqual(['start','inspect','start']);
  expect(f.calls[2]).toEqual(original);
  expect((await read(f.task.id)).result.native_agent).not.toHaveProperty('capacity_wait');
  expect((await f.rows()).map(r=>r.run_id)).toEqual([original.run_id]);
 });

 test.each([false,true])('签名容量等待到期后只认原宿主未启动终态，遵循取消意图：%s',async cancel=>{
  const f=await fixture();await f.run();const [original]=f.calls;
  if(cancel){
   expect(await requestNativeAgentCancellation(state.pool,f.task.id)).toEqual({matched:true});
   f.respond(missing);await f.reap();expect(f.calls.map(r=>r.action)).toEqual(['start','cancel']);
  }
  f.at(original.deadline_ms+1);f.respond(r=>r.action==='start'?expired(r):missing(r));
  await f.reap();
  const task=await read(f.task.id);expect(task.status).toBe(cancel?'cancelled':'queued');
  const [old]=await f.rows();expect(old.ended_at).toBeTruthy();
  const lease=(await state.pool.query('SELECT released_at FROM task_leases WHERE task_id=$1',[f.task.id])).rows[0];
  expect(lease.released_at).toBeTruthy();
  expect(f.calls.filter(r=>r.action==='start')).toEqual([original,original]);
  if(!cancel){
   expect(task.result.native_agent).toBeUndefined();
   expect(old.result.native_agent_preflight_receipt).toEqual(expired(original));
   f.at(Date.parse(task.payload.next_run_at)+1);f.respond(r=>running(r));
   expect(await f.run()).toMatchObject({success:true,status:'running'});
   expect((await f.rows()).filter(r=>!r.ended_at)).toHaveLength(1);
   expect(f.calls.at(-1).run_id).not.toBe(original.run_id);
  }
 });

 test('容量等待重送原请求断线时保留下次核验时间，并发观察不重复重送',async()=>{
  const f=await fixture();await f.run();
  const initial=(await read(f.task.id)).result.native_agent.capacity_wait;
  f.at(initial.retry_at_ms+1);
  f.respond(r=>{if(r.action==='inspect')return missing(r);throw Error('native_agent_transport_unconfirmed');});
  await Promise.all([f.run(),f.run()]);
  const current=(await read(f.task.id)).result.native_agent.capacity_wait;
  expect(current.retry_at_ms).toBeGreaterThan(f.services.now());
  await f.reap();
  expect(f.calls.filter(r=>r.action==='start')).toHaveLength(2);
  expect((await f.rows())[0].ended_at).toBeNull();
 });

 test('迟到的签名容量等待不能覆盖并发读取的真实运行',async()=>{
  const f=await fixture();let deliver,dispatched;
  const pending=new Promise(resolve=>{dispatched=resolve;});
  f.respond(r=>{dispatched();return new Promise(resolve=>{deliver=()=>resolve(wait(r));});});
  const first=f.run();await pending;
  const original=f.calls[0];f.respond(()=>running(original));
  expect(await f.run()).toMatchObject({success:true,status:'running'});
  deliver();await first;
  const binding=(await read(f.task.id)).result.native_agent;
  expect(binding.receipt.status).toBe('running');expect(binding).not.toHaveProperty('capacity_wait');
  expect(await f.rows()).toHaveLength(1);
 });

 test('容量等待并发取消先于重送时只保留原任务停止意图',async()=>{
  const f=await fixture();await f.run();
  f.at((await read(f.task.id)).result.native_agent.capacity_wait.retry_at_ms+1);
  let deliver,notify;const inspecting=new Promise(resolve=>{notify=resolve;});
  f.respond(r=>new Promise(resolve=>{deliver=()=>resolve(missing(r));notify();}));
  const observed=f.run();await inspecting;
  expect(await requestNativeAgentCancellation(state.pool,f.task.id)).toEqual({matched:true});
  deliver();await observed;
  expect(f.calls.map(r=>r.action)).toEqual(['start','inspect']);
  const bound=(await read(f.task.id)).result.native_agent;
  expect(bound.cancel_requested).toBe(true);expect((await f.rows())[0].ended_at).toBeNull();
 });

 test('最初的容量等待回执与旧 inspect 交错时，较早观察不能越过取消重送',async()=>{
  const f=await fixture();let allowWait,allowMissing,onStart,onInspect;
  const started=new Promise(resolve=>{onStart=resolve;});const inspecting=new Promise(resolve=>{onInspect=resolve;});
  f.respond(r=>new Promise(resolve=>{
   if(r.action==='start'){allowWait=()=>resolve(wait(r));onStart();}
   else{allowMissing=()=>resolve(missing(r));onInspect();}
  }));
  const original=f.run();await started;
  const older=f.run();await inspecting;
  allowWait();await original;await requestNativeAgentCancellation(state.pool,f.task.id);
  f.respond(r=>running(r));allowMissing();await older;
  expect(f.calls.map(r=>r.action)).toEqual(['start','inspect']);
 });

 test('容量等待过期后身份不符的未启动回执继续保留原运行',async()=>{
  const f=await fixture();await f.run();const original=f.calls[0];f.at(original.deadline_ms+1);
  f.respond(r=>r.action==='start'?{...expired(r),input_digest:'x'.repeat(64)}:missing(r));await f.reap();
  expect((await read(f.task.id)).status).toBe('in_progress');
  const [row]=await f.rows();expect(row.run_id).toBe(original.run_id);expect(row.ended_at).toBeNull();
 });

 async function cancelBeforeWait(){
  const f=await fixture(),token=randomUUID();
  let release,started;
  const issued=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  f.respond(r=>callManagedInvestigation(host,r,{token,resolveWorker:()=>'http://127.0.0.1:5222',
   fetchFn:async(_url,options)=>{
    const {challenge,bundle_sha256,request}=JSON.parse(options.body);
    started();await gate;
    const evidence={challenge,bundle_sha256,action:request.action,receipt:wait(request)};
    const signature=createHmac('sha256',token).update(JSON.stringify(evidence)).digest('hex');
    return Response.json({evidence,signature},{status:429});
   }}));
  const first=f.run();await issued;
  expect(await requestNativeAgentCancellation(state.pool,f.task.id)).toEqual({matched:true});
  return {f,release,first,original:f.calls[0]};
 }

 test('先取消后收到首次签名容量回执，原运行只在过期未启动核验后释放',async()=>{
  const {f,release,first,original}=await cancelBeforeWait();
  release();expect(await first).toMatchObject({wait:true,runId:original.run_id});
  expect((await read(f.task.id)).result.native_agent).toMatchObject({
   cancel_requested:true,capacity_wait:{receipt:wait(original)},request:original});
  f.respond(missing);await f.reap();
  expect(f.calls.map(r=>r.action)).toEqual(['start','cancel']);
  expect((await f.rows())[0].ended_at).toBeNull();
  f.at(original.deadline_ms+1);
  f.respond(r=>r.action==='start'?expired(r):missing(r));
  await f.reap();await f.reap();
  expect(f.calls.map(r=>r.action)).toEqual(['start','cancel','cancel','start']);
  expect(f.calls.at(-1)).toEqual(original);
  expect((await read(f.task.id)).status).toBe('cancelled');
  const rows=await f.rows();expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({run_id:original.run_id,status:'cancelled',result:{
   native_agent_capacity_wait:wait(original),native_agent_preflight_receipt:expired(original)}});
  expect(rows[0].ended_at).toBeTruthy();
  expect((await state.pool.query('SELECT task_id FROM task_leases WHERE task_id=$1 AND released_at IS NULL',[f.task.id])).rows).toEqual([]);
  expect((await state.pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[f.task.id])).rows).toEqual([]);
 });

 test('先取消后收到首次签名容量回执，已观察到运行时保留宿主运行证据',async()=>{
  const {f,release,first,original}=await cancelBeforeWait();
  f.respond(()=>running(original));await f.run();
  release();expect(await first).toMatchObject({dispatchUncertain:true});
  const bound=(await read(f.task.id)).result.native_agent;
  expect(bound.cancel_requested).toBe(true);expect(bound.receipt).toEqual(running(original));
  expect(bound).not.toHaveProperty('capacity_wait');
 });

 test.each([
  ['任务已终止',"UPDATE tasks SET status='cancelled' WHERE id=$1"],
  ['运行已终止',"UPDATE task_runs SET status='cancelled',ended_at=NOW() WHERE task_id=$1"],
  ['冻结请求已换单',"UPDATE tasks SET result=jsonb_set(result,'{native_agent,request,task_id}',to_jsonb(gen_random_uuid()::text)) WHERE id=$1"],
 ])('先取消后收到首次签名容量回执，%s 时保留原状态',async(_label,sql)=>{
  const {f,release,first}=await cancelBeforeWait();
  await state.pool.query(sql,[f.task.id]);const before=await read(f.task.id);
  release();expect(await first).toMatchObject({dispatchUncertain:true});
  expect((await read(f.task.id)).result).toEqual(before.result);
  expect((await read(f.task.id)).status).toEqual(before.status);
 });

 test('容量回执身份冲突保留原预约未知',async()=>{
  const f=await fixture();f.respond(r=>({...wait(r),request_nonce:'forged'}));
  expect(await f.run()).toMatchObject({dispatchUncertain:true});
  expect((await read(f.task.id)).result.native_agent).not.toHaveProperty('capacity_wait');
  expect((await f.rows())[0].ended_at).toBeNull();
 });
 test('二十条尚未到期的容量等待不阻塞真实运行的观察',async()=>{
  const ids=[];
  for(let i=0;i<20;i++){const held=await fixture();await held.run();ids.push(held.task.id);}
  await state.pool.query("UPDATE tasks SET updated_at=NOW()-interval '2 days' WHERE id=ANY($1::uuid[])",[ids]);
  const f=await fixture();f.respond(r=>running(r));await f.run();
  await state.pool.query("UPDATE tasks SET updated_at=NOW()-interval '1 day' WHERE id=$1",[f.task.id]);
  f.respond(()=>running(f.calls[0]));await f.reap();
  expect(f.calls.map(r=>r.action)).toEqual(['start','inspect']);
 });

}
