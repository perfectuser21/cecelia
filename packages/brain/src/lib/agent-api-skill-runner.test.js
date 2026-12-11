import { describe, it, expect, vi, afterEach } from 'vitest';
import { hashAgentSkillBundle } from './agent-skill-bundle.js';
import { runAgentApiSkill } from './agent-api-skill-runner.js';
import { startRun, finishRun } from './task-run.js';

afterEach(() => vi.unstubAllGlobals());

function agentStream(failed = false) {
 const session_id='sess_test', turn_id='turn_test';
 const events=[{type:'agent.session.created',session:{id:session_id}},
  {type:'agent.session.turn.created',session_id,turn:{id:turn_id,subagent_id:null}},
  ...(failed ? [{type:'agent.session.turn.failed',session_id,turn:{id:turn_id,subagent_id:null}}] : [
   {type:'agent.session.turn.output_text.done',session_id,turn_id,item_id:'msg_0',output_index:0,content_index:0,text:'真实客户端结果'},
   {type:'agent.session.turn.completed',session_id,turn:{id:turn_id,subagent_id:null,status:'completed'}}])];
 return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{status:201,headers:{'Content-Type':'text/event-stream'}});
}

function fixture() {
 const files=[{path:'SKILL.md',content:'技能'}],skill={name:'test-skill',source_commit:'a'.repeat(40),bundle_sha256:hashAgentSkillBundle(files)};
 let registry={name:skill.name,status:'active',metadata:{agent_api:{...skill}}};
 let task={id:'task-1',tenant_id:'tenant-1',status:'in_progress',claimed_by:'worker',claim_epoch:'2026-01-01 00:00:00+00',title:'标题',description:'正文',result:{prior:true},payload:{tenant_id:'tenant-1',notion_page_id:'page-1',execution_mode:'agents-api-skill',agent_api_skill:skill}},run=null,backup;
 const db={release(){},query:vi.fn(async(sql,args=[])=>{
  if(sql==='BEGIN'){backup=structuredClone({task,run});return {rows:[]};} if(sql==='COMMIT')return {rows:[]};
  if(sql==='ROLLBACK'){({task,run}=backup);return {rows:[]};}
  if(sql.includes('FROM tasks WHERE id=$1 FOR UPDATE'))return {rows:task.id===args[0]?[structuredClone(task)]:[]};
  if(sql.includes('FROM skill_registry'))return {rows:registry && registry.name===args[0]?[structuredClone(registry)]:[]};
  if(sql.includes('FROM task_leases'))return {rows:[{task_id:task.id}]};
  if(sql.includes('INSERT INTO task_runs')){run={id:'row-1',task_id:args[0],run_id:args[1],status:'running',ended_at:null,context:JSON.parse(args[2])};return {rows:[{id:run.id,run_id:run.run_id}]};}
  if(sql.includes('UPDATE task_runs')){if(!run||run.run_id!==args[0]||run.ended_at)return {rows:[]};Object.assign(run,{status:args[1],result:JSON.parse(args[2]),error_message:args[3],ended_at:'now'});return {rows:[{id:run.id,task_id:run.task_id,status:run.status,result:run.result}]};}
  if(sql.includes('SELECT id FROM task_runs'))return {rows:sql.includes('id<>$2')?[]:run&&!run.ended_at?[run]:[]};
  if(sql.includes('SELECT * FROM task_runs'))return {rows:run&&run.task_id===args[0]&&run.run_id===args[1]?[structuredClone(run)]:[]};
  if(sql.includes('UPDATE tasks SET result=')){task.result.agent_api_skill=JSON.parse(args[1]);if(args[2])task.result.agent_api_skill_delivery=JSON.parse(args[2]);return {rows:[{id:task.id}]};}
  if(sql.includes("UPDATE tasks SET status='blocked'")){task.status='blocked';if(args[1])task.blocked_detail=JSON.parse(args[1]);if(args[2])task.result.agent_api_skill=JSON.parse(args[2]);return {rows:[{id:task.id}]};}
  if(sql.startsWith('UPDATE tasks SET status =')){task.status=sql.includes("status = 'completed'")?'completed':'failed';task.claimed_by=null;task.claim_epoch=null;Object.assign(task.result,JSON.parse(args[1]));return {rows:[{id:task.id,status:task.status}],rowCount:1};}
  throw Error('unexpected SQL');
 })};
 const startRun=vi.fn(async({taskId,runId,source,context})=>{run={id:'row-1',task_id:taskId,run_id:runId,status:'running',ended_at:null,context:{source,...context}};return {id:run.id,run_id:runId,created:true};});
 const finishRun=vi.fn(async({runId,status,result,error},deps)=>{if(run?.run_id!==runId||run.ended_at)return {updated:false};Object.assign(run,{status,result,error_message:error,ended_at:'now'});await deps.emit('run.finished','task-run',{runId,taskId:run.task_id,status,result});return {updated:true};});
 const runAgent=vi.fn(async()=>({text:'执行结果',sessionId:'sess_example',cleanupStatus:'deleted'}));
 const options={pool:{connect:async()=>db},readConfig:()=>({apiKey:'secret-key',model:'model'}),uuid:()=> 'run-1',resolveBundle:async()=>({...skill,files}),startRun,finishRun,runAgent,emit:vi.fn(),afterTerminalTransition:vi.fn()};
 const input={taskId:task.id,tenantId:task.tenant_id,owner:{claimer:'worker',claimEpoch:task.claim_epoch}};
 return {input,options,get task(){return task;},get run(){return run;},get registry(){return registry;},set registry(value){registry=value;},db,runAgent,startRun,finishRun};
}
describe('Agent API Skill 单次运行',()=>{
 it('终态提交时已持久化待交付事件，进程中断后仍可发现',async()=>{
  const f=fixture(); f.options.finishRun=finishRun;
  let commits=0, committed;
  const query=f.db.query.getMockImplementation();
  f.db.query.mockImplementation(async(sql,args)=>{
   const result=await query(sql,args);
   if(sql==='COMMIT' && ++commits===2) committed=structuredClone(f.task);
   return result;
  });
  await runAgentApiSkill(f.input,f.options);
  expect(committed.result.agent_api_skill_delivery).toMatchObject({
   run:{state:'pending',event:{eventType:'run.finished',payload:{runId:'run-1',taskId:'task-1',status:'success'}}},
   task:{state:'pending',status:'completed'},
  });
 });
 it.each(['paused','needs_review'])('迟到结果不覆盖 %s',async state=>{
  const f=fixture(); f.options.finishRun=finishRun;
  f.runAgent.mockImplementation(async()=>{Object.assign(f.task, state==='paused' ? {status:'paused'} : {status:'blocked',blocked_reason:'needs_review',blocked_detail:{reason:'lease expired'}});return {text:'迟到结果',sessionId:'sess_late',cleanupStatus:'deleted'};});
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');
  expect(f.task.status).toBe(state==='paused'?'paused':'blocked');
  expect(f.task.result.agent_api_skill_delivery.task).toBeNull();
  expect(f.run.result.agent_api_skill.output_text).toBe('迟到结果');
 });
 it('租约过期但尚未回收时保留结果并转待核查',async()=>{
  const f=fixture(); f.options.finishRun=finishRun;
  let expired=false; const query=f.db.query.getMockImplementation();
  f.db.query.mockImplementation(async(sql,args)=>sql.includes('FROM task_leases') && expired ? {rows:[{task_id:f.task.id,live:false,released_at:null}]} : query(sql,args));
  f.runAgent.mockImplementation(async()=>{expired=true;return {text:'迟到结果',sessionId:'sess_late',cleanupStatus:'deleted'};});
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');
  expect(f.task.status).toBe('blocked'); expect(f.task.result.agent_api_skill_delivery.task).toBeNull();
 });
 it('任务无人认领但原租约已被新租约替换时拒绝结算',async()=>{
  const f=fixture(); let replaced=false; const query=f.db.query.getMockImplementation();
  f.db.query.mockImplementation(async(sql,args)=>sql.includes('FROM task_leases') && replaced ? {rows:[]} : query(sql,args));
  f.runAgent.mockImplementation(async()=>{replaced=true;Object.assign(f.task,{status:'queued',claimed_by:null,claim_epoch:null});return {text:'旧结果',sessionId:'sess_late',cleanupStatus:'deleted'};});
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',diagnostic_code:'agent_skill_lease_invalid'});
  expect(f.run.status).toBe('running'); expect(f.task.result.agent_api_skill.state).toBe('submitted_or_unknown');
 });
 it('人工暂停时终态提交不能产生最终任务交付',async()=>{
  const f=fixture(); f.options.finishRun=finishRun;
  f.runAgent.mockImplementation(async()=>{Object.assign(f.task,{status:'blocked',blocked_reason:'owner_hold'});return {text:'完成',sessionId:'sess_hold',cleanupStatus:'deleted'};});
  await runAgentApiSkill(f.input,f.options);
  expect(f.task.result.agent_api_skill_delivery).toMatchObject({run:{event:{eventType:'run.finished'}},task:null});
 });
 it('运行结算未捕获到事件时回滚，不伪称结算成功',async()=>{
  const f=fixture(); f.options.finishRun=vi.fn().mockResolvedValue({updated:true});
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed'});
  expect(f.task.status).toBe('in_progress'); expect(f.task.result.agent_api_skill_delivery).toBeUndefined();
 });
 it('结算数据库错误仅返回有界错误码，不暴露原始错误',async()=>{
  const f=fixture(); f.finishRun.mockRejectedValue(Object.assign(new Error('private input secret'),{code:'42703'}));
  const result=await runAgentApiSkill(f.input,f.options);
  expect(result).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed',diagnostic_code:'postgres_42703'});
  expect(JSON.stringify(result)).not.toMatch(/private|secret/);
 });
 it('运行期间数据库异常只显示允许的诊断码',async()=>{
  const f=fixture(); f.runAgent.mockRejectedValue(Object.assign(new Error('private input secret'),{code:'42P01'}));
  const result=await runAgentApiSkill(f.input,f.options);
  expect(result).toMatchObject({state:'uncertain',reason:'agent_result_uncertain',diagnostic_code:'postgres_42P01'});
  expect(JSON.stringify(result)).not.toMatch(/private|secret/);
 });
 it.each(['success','failed','uncertain'])('运行期间人工暂停后保留暂停和 %s 回执',async state=>{
  const f=fixture(); f.options.finishRun=finishRun;
  f.runAgent.mockImplementation(async()=>{
   Object.assign(f.task,{status:'blocked',blocked_reason:'owner_hold',blocked_detail:{message:'人工暂停'}});
   if(state==='failed') throw Object.assign(Error('failed'),{code:'AGENTS_TURN_FAILED'});
   if(state==='uncertain') throw Object.assign(Error('timeout'),{code:'AGENTS_TIMEOUT'});
   return {text:'暂停后的真实输出',sessionId:'sess_hold',cleanupStatus:'deleted'};
  });
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe(state);
  expect(f.task).toMatchObject({status:'blocked',blocked_reason:'owner_hold',blocked_detail:{message:'人工暂停'}});
  expect(f.task.result.agent_api_skill.state).toBe(state);
  if(state==='success') expect(f.run.result.agent_api_skill.output_text).toBe('暂停后的真实输出');
  expect(f.run.status).toBe(state==='success'?'success':state==='failed'?'failed':'running');
  expect(f.options.afterTerminalTransition).not.toHaveBeenCalled();
  await runAgentApiSkill(f.input,f.options); expect(f.runAgent).toHaveBeenCalledTimes(1);
 });
 it('暂停后恢复且旧运行仍在执行时记录原运行结果，不重发',async()=>{
  const f=fixture(); f.runAgent.mockImplementation(async()=>{
   Object.assign(f.task,{status:'queued',claimed_by:null,claim_epoch:null});
   return {text:'恢复后的结果',sessionId:'sess_resume',cleanupStatus:'deleted'};
  });
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');
  expect(f.run.status).toBe('success'); expect(f.task.status).toBe('queued');
  expect(f.runAgent).toHaveBeenCalledTimes(1);
 });
 it('旧运行不能越过新 claim 写入结果',async()=>{
  const f=fixture(); f.runAgent.mockImplementation(async()=>{
   Object.assign(f.task,{status:'in_progress',claimed_by:'new-worker',claim_epoch:'2026-01-02 00:00:00+00'});
   return {text:'旧结果',sessionId:'sess_old',cleanupStatus:'deleted'};
  });
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed',diagnostic_code:'agent_skill_owner_conflict'});
  expect(f.run.status).toBe('running'); expect(f.task.claimed_by).toBe('new-worker');
 });
 it.each(['missing','disabled','commit','hash'])('注册表 %s 时禁止调用',async change=>{
  const f=fixture(); if(change==='missing') f.registry=null; else if(change==='disabled') f.registry.status='deprecated';
  else if(change==='commit') f.registry.metadata.agent_api.source_commit='b'.repeat(40); else f.registry.metadata.agent_api.bundle_sha256='c'.repeat(64);
  await expect(runAgentApiSkill(f.input,f.options)).rejects.toMatchObject({code:'agent_skill_registry_invalid'});
  expect(f.runAgent).not.toHaveBeenCalled(); expect(f.startRun).not.toHaveBeenCalled();
 });
 it.each([401,403,429])('上游 HTTP %s 明确拒绝后写失败终态',async status=>{
  const f=fixture(); delete f.options.runAgent; vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status})));
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'failed'});
  expect(f.task.status).toBe('failed'); expect(f.run.status).toBe('failed');
 });
 it('提交后持久化交付身份，重放不再运行 Agent',async()=>{
  const f=fixture(); f.options.finishRun=finishRun;
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');
  expect(f.task.result.agent_api_skill_delivery).toMatchObject({run:{state:'pending'},task:{state:'pending',status:'completed'}});
  await runAgentApiSkill(f.input,f.options); expect(f.runAgent).toHaveBeenCalledTimes(1);
 });
 it('登记行由运行事务读取并原样交给包读取器',async()=>{
  const f=fixture(); const reader=vi.fn(f.options.resolveBundle); f.options.resolveBundle=reader;
  await runAgentApiSkill(f.input,f.options);
  expect(f.db.query.mock.calls.some(([sql,args])=>sql.includes('FROM skill_registry') && sql.includes('FOR UPDATE') && args[0]==='test-skill')).toBe(true);
  expect(reader).toHaveBeenCalledWith(f.registry);
 });
 it('预留提交后撤销不改变已授权的单次运行',async()=>{
  const f=fixture(); const query=f.db.query.getMockImplementation(); let commits=0;
  f.db.query.mockImplementation(async(sql,args)=>{const result=await query(sql,args); if(sql==='COMMIT' && ++commits===1) f.registry.status='deprecated'; return result;});
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success'); expect(f.runAgent).toHaveBeenCalledTimes(1);
 });
 it('终态提交失败不触发事件和接棒',async()=>{
  const f=fixture(); f.options.finishRun=finishRun;
  const query=f.db.query.getMockImplementation(); f.db.query.mockImplementation(async(sql,args)=>{
   if(sql.startsWith('UPDATE tasks SET status =')) throw Error('fixture'); return query(sql,args);
  });
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed'});
  expect(f.options.emit).not.toHaveBeenCalled(); expect(f.options.afterTerminalTransition).not.toHaveBeenCalled();
  expect(f.run.status).toBe('running');
 });
 it('上游 500 和已有会话的拒绝保留未知状态',async()=>{
  const a=fixture(); delete a.options.runAgent; vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(null,{status:500})));
  expect((await runAgentApiSkill(a.input,a.options)).state).toBe('uncertain');
  const b=fixture(); b.runAgent.mockRejectedValue(Object.assign(Error('fixture'),{code:'AGENTS_UPSTREAM_AUTH',sessionId:'sess_foo'}));
  expect((await runAgentApiSkill(b.input,b.options)).state).toBe('uncertain');
 });
 it('真实客户端接收技能文件并将运行回执写入投影合同，重复执行不重发',async()=>{
  const f=fixture(); delete f.options.runAgent; f.options.startRun=startRun; f.options.finishRun=finishRun;
  const fetchImpl=vi.fn().mockResolvedValueOnce(agentStream()).mockResolvedValueOnce(new Response(null,{status:200}));
  vi.stubGlobal('fetch',fetchImpl);
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'success',output_text:'真实客户端结果'});
  expect(f.run.result.agent_api_skill).toMatchObject({skill_name:'test-skill',output_text:'真实客户端结果',cleanup_status:'deleted'});
  expect(f.run.context.agent_api_skill.skill).toEqual(f.task.payload.agent_api_skill);
  expect(JSON.parse(fetchImpl.mock.calls[0][1].body).environment.files[0].path).toBe('/workspace/capabilities/test-skill/SKILL.md');
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
 });
 it('真实客户端失败回执嵌套保存且重试不重发',async()=>{
  const f=fixture(); delete f.options.runAgent; f.options.startRun=startRun; f.options.finishRun=finishRun;
  const fetchImpl=vi.fn().mockResolvedValueOnce(agentStream(true)).mockResolvedValueOnce(new Response(null,{status:200}));
  vi.stubGlobal('fetch',fetchImpl);
  expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'failed',reason:'agent_turn_failed'});
  expect(f.run.result.agent_api_skill).toMatchObject({reason:'agent_turn_failed',cleanup_status:'deleted'});
  expect((await runAgentApiSkill(f.input,f.options)).state).toBe('failed');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
 });
 it('预留后调用并结算，保留结果',async()=>{const f=fixture();f.runAgent.mockImplementation(async()=>{expect(f.run.status).toBe('running');expect(f.task.result.agent_api_skill.run_id).toBe('run-1');return {text:'执行结果',sessionId:'sess_example',cleanupStatus:'deleted'};});const r=await runAgentApiSkill(f.input,f.options);expect(r).toMatchObject({state:'success',skill_name:'test-skill',output_text:'执行结果',cleanup_status:'deleted'});expect(r.session_id_sha256).toMatch(/^[a-f0-9]{64}$/);expect(f.task.status).toBe('completed');expect(f.run.status).toBe('success');expect(f.task.result.prior).toBe(true);expect(JSON.stringify(f.task)).not.toContain('sess_example');});
 it('使用真实运行账本函数及隔离数据库适配器',async()=>{const f=fixture();f.options.startRun=startRun;f.options.finishRun=finishRun;expect((await runAgentApiSkill(f.input,f.options)).state).toBe('success');expect(f.run.status).toBe('success');expect(f.task.status).toBe('completed');});
 it('明确失败一致结算并脱敏',async()=>{const f=fixture();f.runAgent.mockRejectedValue(Object.assign(new Error('secret-key private'),{code:'AGENTS_TURN_FAILED',cleanupStatus:'deleted'}));const r=await runAgentApiSkill(f.input,f.options);expect(r.state).toBe('failed');expect(f.task.status).toBe('failed');expect(f.run.status).toBe('failed');expect(JSON.stringify({task:f.task,run:f.run,r})).not.toMatch(/secret-key|private/);});
 it('超时阻断且重复调用不重发',async()=>{const f=fixture();f.runAgent.mockRejectedValue(Object.assign(new Error('raw'),{code:'AGENTS_TIMEOUT'}));expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',reason:'agent_timeout'});expect(f.task.status).toBe('blocked');expect(f.run.status).toBe('running');expect((await runAgentApiSkill(f.input,f.options)).state).toBe('uncertain');expect(f.runAgent).toHaveBeenCalledTimes(1);});
 it('已有预留只观察，模拟中断和并发',async()=>{const f=fixture();let release;f.runAgent.mockImplementation(()=>new Promise(resolve=>{release=resolve;}));const first=runAgentApiSkill(f.input,f.options);while(!release)await new Promise(resolve=>setImmediate(resolve));expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',run_status:'running'});expect(f.runAgent).toHaveBeenCalledTimes(1);release({text:'完成',sessionId:'sess_a',cleanupStatus:'deleted'});await first;});
 it('结算失败回滚并保持不确定',async()=>{const f=fixture();f.finishRun.mockResolvedValue({updated:false});expect(await runAgentApiSkill(f.input,f.options)).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed'});expect(f.task.status).toBe('in_progress');expect(f.run.status).toBe('running');expect((await runAgentApiSkill(f.input,f.options)).state).toBe('uncertain');expect(f.runAgent).toHaveBeenCalledTimes(1);});
 it('拒绝跨租户和错误技能包',async()=>{const f=fixture();await expect(runAgentApiSkill({...f.input,tenantId:'other'},f.options)).rejects.toMatchObject({code:'agent_skill_identity_conflict'});f.options.resolveBundle=async()=>({name:'test-skill',source_commit:'b'.repeat(40),bundle_sha256:'c'.repeat(64),files:[]});await expect(runAgentApiSkill(f.input,f.options)).rejects.toMatchObject({code:'agent_skill_bundle_invalid'});expect(f.runAgent).not.toHaveBeenCalled();expect(f.startRun).not.toHaveBeenCalled();});
 it('拒绝已预留运行的任务归属变化',async()=>{const f=fixture();f.runAgent.mockRejectedValue(new Error('interrupted'));await runAgentApiSkill(f.input,f.options);f.run.task_id='other-task';await expect(runAgentApiSkill(f.input,f.options)).rejects.toMatchObject({code:'agent_skill_run_conflict'});expect(f.runAgent).toHaveBeenCalledTimes(1);});
 it('运行账插入失败不调用 Agent',async()=>{const f=fixture();f.startRun.mockResolvedValue({id:null,created:false});await expect(runAgentApiSkill(f.input,f.options)).rejects.toMatchObject({code:'agent_skill_run_unrecorded'});expect(f.runAgent).not.toHaveBeenCalled();expect(f.task.result.agent_api_skill).toBeUndefined();});
});
