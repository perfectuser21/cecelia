import {createHmac, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {afterEach, expect, test, vi} from 'vitest';
import {nativeAgentTransport} from '../../src/lib/native-agent-transport.js';
const require = createRequire(import.meta.url);
const {createFleetWorkerServer} = require('./fleet-worker.cjs');
const token = 'isolated-investigation-transport-fixture';
const host = {transport:'fleet-investigation/v1',machine_id:'us-mac-m4',bundle_sha256:'e'.repeat(64)};
const operation = {protocol:'native-agent/v1',action:'inspect',tenant:'default',department:'coding-investigation',
  role:'research',account_ref:'brain-default',task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),input_digest:'a'.repeat(64)};
const receipt = {...operation,status:'unknown',launch_state:'unknown',execution_stopped:false};
let server;
afterEach(async()=>{if(server){server.closeAllConnections();await new Promise(done=>server.close(done));server=null;}});
async function service(investigationRunner) {
  server=createFleetWorkerServer({machineId:'us-mac-m4',attemptToken:token,investigationRunner});
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return 'http://127.0.0.1:'+server.address().port;
}
test('已认证 Fleet 将固定原生调查交给服务角色，并校验绑定当前请求的回执',async()=>{
  const inspect=vi.fn(async()=>receipt);
  const endpoint=await service({inspect});
  const options={resolveWorker:()=>endpoint,token,spawnFn:()=>{throw Error('调查不应读取交互账户');}};
  await expect(nativeAgentTransport(host,operation,options)).resolves.toEqual(receipt);
  expect(inspect).toHaveBeenCalledWith(host.bundle_sha256,operation);
});
test('未认证请求、其他角色和客户端路径不能启动或检查服务端进程',async()=>{
  const inspect=vi.fn(async()=>receipt), endpoint=await service({inspect});
  const send=(body,auth=token)=>fetch(endpoint+'/coding/investigation/native',{method:'POST',
    headers:{'content-type':'application/json',authorization:'Bearer '+auth},body:JSON.stringify(body)});
  const body={bundle_sha256:host.bundle_sha256,challenge:randomUUID(),request:operation};
  expect((await send(body,'wrong')).status).toBe(401);
  expect((await send({...body,request:{...operation,role:'agent'}})).status).toBe(400);
  expect((await send({...body,command:'/untrusted'})).status).toBe(400);
  expect(inspect).not.toHaveBeenCalled();
});
test('旧请求的有效签名不证明当前操作已执行',async()=>{
  const stale={bundle_sha256:host.bundle_sha256,challenge:randomUUID(),action:'inspect',receipt};
  const signature=createHmac('sha256',token).update(JSON.stringify(stale)).digest('hex');
  const fetchFn=vi.fn(async()=>Response.json({evidence:stale,signature}));
  await expect(nativeAgentTransport(host,operation,{token,resolveWorker:()=>'http://127.0.0.1:19991',fetchFn})).rejects.toThrow('native_agent_transport_unconfirmed');
  expect(fetchFn).toHaveBeenCalledTimes(1);
});
test('新运行预约前读回已签发行的可用性，预检本身不启动模型',async()=>{
  const ready=vi.fn(async sha=>({bundle_sha256:sha,ready:true}));
  const start=vi.fn(), endpoint=await service({ready,start});
  await expect(nativeAgentTransport(host,{action:'ready'},{token,resolveWorker:()=>endpoint}))
    .resolves.toEqual({bundle_sha256:host.bundle_sha256,ready:true});
  expect(ready).toHaveBeenCalledWith(host.bundle_sha256);
  expect(start).not.toHaveBeenCalled();
});
