import {createHash, createHmac, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import {afterEach, expect, test, vi} from 'vitest';
import {nativeAgentTransport} from '../../src/lib/native-agent-transport.js';
import {createNativeAgentHostFixture} from '../../src/__tests__/helpers/native-agent-host-fixture.js';
const require = createRequire(import.meta.url);
const {createManagedInvestigationRunner} = require('./managed-investigation.cjs');
const {createLocalResourceAdmission, createLocalLaunchAdmission} = require('./local-resource-admission.cjs');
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

test('原生 CLI 对缺失运行及未启动拒绝的非零退出仍交付同一请求的真实回执', async () => {
  const fixture = createNativeAgentHostFixture();
  try {
    const selected = {...host, bundle_sha256:fixture.host.bundle_sha256};
    const resolveRelease = vi.fn(async () => fixture.host);
    const runner = createManagedInvestigationRunner({
      admission:{assertCanLaunch() {},track:async f => f()},
      assertLocalResources:async () => {},resolveRelease,
    });
    const endpoint = await service(runner);
    const options = {resolveWorker:() => endpoint,token};
    const absent = await nativeAgentTransport(selected,operation,options);
    expect(absent).toMatchObject({task_id:operation.task_id,run_id:operation.run_id,
      request_nonce:operation.request_nonce,error:'native_agent_run_not_found',status:'unknown'});
    const prompt = '核对原已授权请求';
    const start = {...operation, action:'start',prompt,model:'gpt-6.2-sol',thinking:'medium',skill_ids:[],
      timeout_ms:60000,deadline_ms:Date.now()+60000,access:'coding-investigation-read-only/v1',
      input_digest:createHash('sha256').update(prompt).digest('hex')};
    const refusal = await nativeAgentTransport(selected,start,options);
    expect(refusal).toMatchObject({run_id:start.run_id,input_digest:start.input_digest,
      status:'rejected',launch_state:'not_started',execution_stopped:true,error:'native_agent_profile_mapping_required'});
    // 旧运行在读取冻结配置后消失，原 start 重放只查原运行。
    resolveRelease.mockResolvedValue({...fixture.host,frozen_run_id:start.run_id});
    const vanished=await nativeAgentTransport(selected,start,options);
    expect(vanished).toMatchObject({run_id:start.run_id,status:'unknown',error:'native_agent_run_not_found'});
    expect(fixture.launches()).toEqual([]);
  } finally {fixture.close();}
});


// 重放现场压力采样，但仍用真实容量判定、HTTP 签名和受限 CLI。
function pressuredAdmission(pressure) {
  const samples = {
    'sysctl -n hw.ncpu':'18', 'sysctl -n hw.memsize':String(128 * 1024 ** 3),
    'sysctl -n vm.loadavg':pressure === 'CPU' ? '{ 43 20 18 }' : '{ 2 2 2 }',
    'memory_pressure -Q':'System-wide memory free percentage: 82%',
    'docker info --format {{json .}}':JSON.stringify({NCPU:6, MemTotal:8 * 1024 ** 3}),
    'df -kP /state':'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 2000000000 1800000000 139000000 ' + (pressure === '磁盘' ? '93%' : '40%') + ' /state',
  };
  const runCommand = async (file,args) => ({stdout:samples[[file,...args].join(' ')]});
  return createLocalResourceAdmission({workerId:'us-mac-m4', platform:'darwin', diskPaths:['/state'],runCommand});
}

test.each(['CPU','磁盘'])('%s 压力阻止新启动时，过期原预约仍用被冻结的历史执行包只读复核', async pressure => {
  const fixture = createNativeAgentHostFixture();
  try {
    const config = JSON.parse(fs.readFileSync(fixture.host.config_path, 'utf8'));
    Object.assign(config.profiles[0],{tenant:'default',department:'coding-investigation',
      role:'research',account_ref:'brain-default',models:['gpt-6.2-sol'],model_aliases:{'gpt-6.2-sol':'gpt-6.2-sol'}});
    fs.writeFileSync(fixture.host.config_path,JSON.stringify(config));
    const resolveRelease = vi.fn(async (sha,requiresCurrentAdmission) => {
      if (requiresCurrentAdmission) throw new Error('该包已由新版接替');
      return fixture.host;
    });
    const drainMarker=path.join(fixture.root,'drain');
    const admission=createLocalLaunchAdmission({markerPath:drainMarker});
    const assertLocalResources=vi.fn(pressuredAdmission(pressure));
    await expect(pressuredAdmission('正常')()).resolves.toBeUndefined();
    await expect(pressuredAdmission(pressure)()).rejects.toMatchObject({statusCode:429});
    const runner=createManagedInvestigationRunner({admission,assertLocalResources,resolveRelease});
    const endpoint=await service(runner);
    const prompt='验证已到期的原绑定', request={...operation,action:'start',prompt,
      model:'gpt-6.2-sol',thinking:'medium',skill_ids:[],timeout_ms:60000,deadline_ms:Date.now()-1000,
      access:'coding-investigation-read-only/v1',input_digest:createHash('sha256').update(prompt).digest('hex')};
    const httpStatuses=[];
    const fetchFn=async (...args) => {
      const response=await fetch(...args);
      httpStatuses.push(response.status);
      return response;
    };
    const send = input => nativeAgentTransport({...host,bundle_sha256:fixture.host.bundle_sha256},input,{token,resolveWorker:()=>endpoint,fetchFn});
    await expect(send({...request,deadline_ms:Date.now()+30000})).rejects.toThrow('native_agent_transport_unconfirmed');
    await expect(send({...request,input_digest:'0'.repeat(64)})).rejects.toThrow('native_agent_transport_unconfirmed');
    await expect(send({...request,timeout_ms:0})).rejects.toThrow('native_agent_transport_unconfirmed');
    expect(assertLocalResources).toHaveBeenCalledTimes(3);
    expect(resolveRelease).not.toHaveBeenCalled();
    const result=await send(request);
    expect(assertLocalResources).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({run_id:request.run_id,error:'native_agent_deadline_invalid',status:'rejected',
      launch_state:'not_started',execution_stopped:true});
    expect(resolveRelease).toHaveBeenCalledWith(fixture.host.bundle_sha256,false,request.run_id);
    let activeAtCutover;
    resolveRelease.mockImplementationOnce(async () => {
      activeAtCutover=admission.snapshot().in_flight_launches;
      fs.writeFileSync(drainMarker,'');
      return fixture.host;
    });
    await expect(send(request)).rejects.toThrow('native_agent_transport_unconfirmed');
    expect(activeAtCutover).toBe(1);
    expect(admission.snapshot()).toMatchObject({draining:true,in_flight_launches:0});
    await expect(send(request)).rejects.toThrow('native_agent_transport_unconfirmed');
    expect(resolveRelease).toHaveBeenCalledTimes(2);
    expect(httpStatuses).toEqual([429,429,429,200,429,429]);
    expect(fs.existsSync(path.join(config.state_dir,request.run_id))).toBe(false);
    expect(fixture.launches()).toEqual([]);
  } finally {fixture.close();}
});

test('非零进程不能用另一运行或伪成功声明签回，过期核对不能落新文件',async()=>{
  const fixture=createNativeAgentHostFixture();
  try {
    const cli=path.join(fixture.root,'probe.cjs'), marker=path.join(fixture.root,'attempted-write');
    const runner=createManagedInvestigationRunner({admission:{assertCanLaunch() {},track:async f=>f()},
      assertLocalResources:async()=>{},resolveRelease:async()=>({...fixture.host,cli_path:cli})});
    const endpoint=await service(runner);
    const send=request=>nativeAgentTransport({...host,bundle_sha256:fixture.host.bundle_sha256},request,
      {token,resolveWorker:()=>endpoint});
    const failed={...operation,status:'unknown',launch_state:'unknown',execution_stopped:false,
      error:'native_agent_run_not_found',summary:'未确认'};
    delete failed.action;
    for(const response of [{...failed,run_id:randomUUID()},{...failed,status:'completed'}]) {
      fs.writeFileSync(cli,'process.stdin.resume();process.stdin.on("end",()=>{console.log('+JSON.stringify(JSON.stringify(response))+');process.exitCode=1;});');
      await expect(send(operation)).rejects.toThrow('native_agent_transport_unconfirmed');
    }
    fs.writeFileSync(cli,'require("node:fs").writeFileSync('+JSON.stringify(marker)+',"new");');
    const prompt='过期核对';
    await expect(send({...operation,action:'start',prompt,model:'gpt-6.2-sol',thinking:'medium',
      skill_ids:[],timeout_ms:1000,deadline_ms:Date.now()-1,access:'coding-investigation-read-only/v1',
      input_digest:createHash('sha256').update(prompt).digest('hex')})).rejects.toThrow('native_agent_transport_unconfirmed');
    expect(fs.existsSync(marker)).toBe(false);
  } finally {fixture.close();}
});
