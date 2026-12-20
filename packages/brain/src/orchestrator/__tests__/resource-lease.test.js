import {test,expect,vi,afterEach} from 'vitest';
import {runFoundationWorkerOnce} from '../../../scripts/commander-workflow/foundation-worker.mjs';
const f=vi.hoisted(()=>({prepare:vi.fn(),adapter:vi.fn()}));
vi.mock('../../../scripts/commander-workflow/foundation-worker-bundle.mjs',()=>({prepareFoundationJob:f.prepare}));
vi.mock('../../../scripts/commander-workflow/resource-adapter.mjs',()=>({loadResourceAdapter:()=>f.adapter}));
const minute=60000;
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();f.adapter.mockReset();});
function fixture(){
 vi.useFakeTimers();
 const task_id='11111111-1111-4111-8111-111111111111',run_id='22222222-2222-4222-8222-222222222222';
 const config={machine_id:'host',brain_url:'http://localhost:5221',resource_lease_adapter:{path:'/opt/test',sha256:'a'.repeat(64)}};
 const run={task_id,run_id,cleanup_deadline_ms:Date.now()+50*minute,contract:{workflow:'inventory_check',activities:[]}};
 const assignment={task_id,run_id,machine_id:config.machine_id,device_binding:{device_name:'fixture'}};
 const profile={managed_resource_assignment:assignment};
 f.prepare.mockReturnValue({manifest:{run,profile},agentWorkflow:true});
 const lock={device_name:'fixture',locked_by:task_id,lease_version:'31',expired:false,expires_at:new Date(Date.now()+48*minute).toISOString()};
 const fetch=vi.fn(async()=>({ok:true,json:async()=>({success:true,locks:[lock]})}));
 vi.stubGlobal('fetch',fetch);
 const request=async route=>route==='/claim'?{job:{task_id,run_id}}:route.endsWith('/ready')?{run}:{task_id,run_id,status:'completed'};
 const start=launch=>runFoundationWorkerOnce(config,{request,launch});
 return {lock,fetch,run,start,profile,config};
}
test('普通库存任务运行44分钟，30分钟本地租约由Worker在到期前续期，退出即停止',async()=>{
 const {start,lock}=fixture();
 let expiry=Date.now()+30*minute,renewals=0;
 f.adapter.mockImplementation(async p=>{

  if(Date.now()>=expiry)return 'review';
  if(expiry-Date.now()<=10*minute){expiry=Date.now()+30*minute;renewals++;return 'renewed';}
  return 'held';
 });
 await start(async()=>{await vi.advanceTimersByTimeAsync(44*minute);});
 expect(f.adapter.mock.calls[0][0]).toMatchObject({device_name:"fixture",valid_until_ms:Date.parse(lock.expires_at)});
 expect(renewals).toBeGreaterThan(0);
 expect(expiry).toBeGreaterThan(Date.now());
 const n=f.adapter.mock.calls.length;
 await vi.advanceTimersByTimeAsync(minute*10);
 expect(f.adapter).toHaveBeenCalledTimes(n);
});
test('中央锁变更版本停止续期，不接管同名新锁',async()=>{
 const {start,lock}=fixture();f.adapter.mockResolvedValue('held');
 let n;await start(async()=>{
  await vi.advanceTimersByTimeAsync(2*minute);
  n=f.adapter.mock.calls.length;lock.lease_version='32';
  await vi.advanceTimersByTimeAsync(3*minute);
 });
 expect(n).toBeGreaterThan(0);expect(f.adapter).toHaveBeenCalledTimes(n);
});
test('未绑定的工作流没有租约副作用',async()=>{
 const {start,profile,fetch}=fixture();delete profile.managed_resource_assignment;
 await start(async()=>vi.advanceTimersByTimeAsync(5*minute));
 expect(fetch).not.toHaveBeenCalled();expect(f.adapter).not.toHaveBeenCalled();
});
test.each([{expired:true},{locked_by:'other'},{lease_version:null},{expires_at:'invalid'}])('无有效中央归属时不接触本机资源 %j',async invalid=>{
 const {start,lock}=fixture();Object.assign(lock,invalid);
 await start(async()=>vi.advanceTimersByTimeAsync(5*minute));
 expect(f.adapter).not.toHaveBeenCalled();
});
test('中央查询短暂异常只等待重查，恢复后本机请求复核即停',async()=>{
 const {start,fetch}=fixture();
 fetch.mockRejectedValueOnce(Error('offline'));f.adapter.mockResolvedValue('review');
 await start(async()=>vi.advanceTimersByTimeAsync(5*minute));
 expect(fetch).toHaveBeenCalledTimes(2);expect(f.adapter).toHaveBeenCalledTimes(1);
});
test('退出异常也停止续期，不延长收尾时限',async()=>{
 const {start,run}=fixture();run.cleanup_deadline_ms=Date.now()+90_000;
 f.adapter.mockResolvedValue('held');
 await start(async()=>{await vi.advanceTimersByTimeAsync(3*minute);throw Error('exit');});
 await vi.advanceTimersByTimeAsync(3*minute);
 expect(f.adapter).toHaveBeenCalledTimes(2);
 expect(f.adapter.mock.calls[0][0].valid_until_ms).toBe(run.cleanup_deadline_ms);
});
test('受管任务未单列收尾时间时沿用业务截止，能启动且不会续到截止之后',async()=>{
 const {start,run}=fixture();delete run.cleanup_deadline_ms;
 run.deadline_ms=Date.now()+90_000;
 f.adapter.mockResolvedValue('held');
 const launch=vi.fn(async()=>vi.advanceTimersByTimeAsync(3*minute));
 await start(launch);
 expect(launch).toHaveBeenCalledOnce();
 expect(f.adapter).toHaveBeenCalledTimes(2);
 expect(f.adapter.mock.calls[0][0].valid_until_ms).toBe(run.deadline_ms);
});
