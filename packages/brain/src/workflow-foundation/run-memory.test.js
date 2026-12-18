import {it,expect,vi} from 'vitest';
import {validateFoundationInput} from './contracts.js';
import {attachRunInsights, idleReviewPoll} from './run-memory.js';

const id = '11223344-1122-4132-8123-112233445566', target = '55667788-1122-4132-8123-112233445566';
const subscription = {tenant_id:'tenant',workflow_id:id,machine_id:'studio',release_id:target};
const job = () => ({tenant_id:'tenant',definition:{workflow_id:id,release_id:target},machine_id:'studio',
 input:{workflow_id:target,through_run_id:id},release:{environment:'production'}});
const load = () => vi.fn(async()=>({sample_size:1,activities:[]}));
const db = {query:vi.fn(async()=>({rows:[]}))};

it('普通流程只能看到自身统计，历史数据和业务输入隔离',async()=>{
 const j=job(), read=load();
 await attachRunInsights(db,j,[],read);
 expect(read).toHaveBeenCalledWith(db,{tenantId:'tenant',workflowId:id,machineId:'studio'});
 expect(j.input.__run_insights.sample_size).toBe(1);
 const noTenant=job(); delete noTenant.tenant_id;
 await attachRunInsights(db,noTenant,[],read);
 expect(read).toHaveBeenCalledTimes(1);
});
it('只有已绑定的同租户机器和发布可选择其他流程与截止点',async()=>{
 for(const change of [{},{tenant_id:'other'},{machine_id:'other'},{release_id:id}]){
  const j=job(),read=load();
  await attachRunInsights(db,j,[{...subscription,...change}],read);
  expect(read.mock.calls[0][1]).toEqual(Object.keys(change).length?{tenantId:'tenant',workflowId:id,machineId:'studio'}:
   {tenantId:'tenant',workflowId:target,throughRunId:id,machineId:"studio"});
 }
});
it('统计故障回滚本次查询，保留正常领取；无样本不注入',async()=>{
 for(const read of [async()=>{throw Error('unavailable');},async()=>({sample_size:0})]){
  const j=job();
  await attachRunInsights(db,j,[],read);
  expect(j.input).not.toHaveProperty('__run_insights');
 }
 expect(db.query).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT run_insights');
});
it('调用方不能注入历史信息，即使开放输入模板',()=>{
 const runtime={kind:'commander-foundation-v1',profile_ref:{repo:'org/test',path:'profile.json',revision:'a'.repeat(40),digest:'sha256:'+'1'.repeat(64)},timeout_ms:5000,input_schema:{type:'object'}};
 expect(()=>validateFoundationInput(runtime,{__run_insights:{}})).toThrow('foundation_input_invalid');
});
it('空闲时才派独立分析，同一机器合并高频轮询，异常不影响正常领取',async()=>{
 const enqueue=vi.fn(async()=>{throw Error('unavailable');});
 const poll=idleReviewPoll(db,enqueue);
 await poll({machine_id:'studio',task_id:id},{job:null});
 await poll({machine_id:'studio'},{job:job()});
 expect(enqueue).not.toHaveBeenCalled();
 await Promise.all([poll({machine_id:'studio'},{job:null}),poll({machine_id:'studio'},{job:null})]);
 expect(enqueue).toHaveBeenCalledTimes(1);
});
it('演练不读取生产历史，超长统计保留锚点与完整分母并标注省略',async()=>{
 const j=job(), read=load();
 j.release.environment='staging';
 await attachRunInsights(db,j,[],read);
 expect(read).not.toHaveBeenCalled();
 const real=job();
 await attachRunInsights(db,real,[subscription],async()=>({
  workflow_id:target,through_run_id:id,sample_size:100,completed:94,failed:6,coverage:{sessions:123},
  issues:Array.from({length:800},(_,i)=>({activity_id:'stage_'+i+'z'.repeat(95),count:i})),
 }));
 expect(real.input.__run_insights).toMatchObject({sample_size:100,through_run_id:id,coverage:{sessions:123},
   omitted:{issues:expect.any(Number)}});
 expect(Buffer.byteLength(JSON.stringify(real.input.__run_insights))).toBeLessThanOrEqual(65536);
});
