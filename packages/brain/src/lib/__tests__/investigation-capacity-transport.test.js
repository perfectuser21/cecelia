import {createHmac, randomUUID} from 'node:crypto';
import {expect,test,vi} from 'vitest';
import {directory} from '../../execution-directory/directory.js';
import {resolveNativeAgentHost} from '../native-agent-transport.js';
import {callManagedInvestigation} from '../managed-investigation-transport.js';

const token='isolated-capacity-transport-test-credential';
const host={machine_id:'us-mac-m4',bundle_sha256:'a'.repeat(64)};
const identity={protocol:'native-agent/v1',tenant:'default',department:'coding-investigation',role:'research',
  account_ref:'brain-default',task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),input_digest:'b'.repeat(64)};
const waiting={status:'waiting_resources',execution_state:'not_started'};
const readyWait={bundle_sha256:host.bundle_sha256,ready:false,...waiting};
const runWait={...identity,...waiting};
function send(action,receipt,{status=429,change,signingToken=token,requestOverrides={}}={}){
  const request=action==='ready'?{action}:{...identity,action,access:'coding-investigation-read-only/v1',...requestOverrides};
  return callManagedInvestigation(host,request,{token,resolveWorker:()=>'http://localhost:5222',fetchFn:async (_url,init)=>{
    const {challenge,bundle_sha256}=JSON.parse(init.body);
    const evidence={challenge,bundle_sha256,action,receipt};
    if(change)change(evidence);
    const signature=createHmac('sha256',signingToken).update(JSON.stringify(evidence)).digest('hex');
    return Response.json({evidence,signature},{status});
  }});
}

test('容量响应须对当前发布包或本次启动的完整身份签名',async()=>{
  await expect(send('ready',readyWait)).resolves.toEqual(readyWait);
  await expect(send('start',runWait)).resolves.toEqual(runWait);
});
test.each([
  ['ready', {...readyWait,ready:true}], ['ready',{...readyWait,bundle_sha256:'e'.repeat(64)}],
  ['inspect',runWait], ['cancel',runWait], ['start',{...runWait,run_id:randomUUID()}],
  ['start',{...runWait,role:'admin'},{requestOverrides:{role:'admin'}}],
  ['start',runWait,{requestOverrides:{access:'write'}}],
  ['start',{...runWait,protocol:'other'}], ['start',{...runWait,request_nonce:null}],
  ['start',{...runWait,execution_state:'unknown'}], ['start',{...runWait,launch_state:'running'}],
  ['start',runWait,{signingToken:'other'}], ['start',runWait,{change:e=>{e.challenge=randomUUID();}}],
  ['start',runWait,{status:200}], ['ready',readyWait,{status:200}],
])('拒绝不相符的容量证据 %s %#',async(action,receipt,options)=>{
  await expect(send(action,receipt,options)).rejects.toThrow('native_agent_transport_unconfirmed');
});

test('新调查把已签的当前发布包容量等待交给 Brain，其他 429 保持传输未确认',async()=>{
  const endpoint='http://127.0.0.1:5222';
  const snapshot={nodes:[{canonical_id:'us-mac-m4',endpoints:{worker:endpoint}}],expiresAt:Date.now()+30000};
  const env={KERNEL_FLEET_BRIDGE_TOKEN:token,BRAIN_NATIVE_AGENT_MACHINE_ID:'us-mac-m4'};
  const fetcher=vi.spyOn(globalThis,'fetch');
  try {
    await directory.withSnapshot(snapshot,async()=>{
      fetcher.mockImplementationOnce(async(_url,init)=>{
        const {action}=JSON.parse(init.body).request;
        const {bundle_sha256,challenge}=JSON.parse(init.body);
        const evidence={action,bundle_sha256,challenge,receipt:{...waiting,bundle_sha256,ready:false}};
        const signature=createHmac('sha256',token).update(JSON.stringify(evidence)).digest('hex');
        return Response.json({evidence,signature},{status:429});
      }).mockImplementationOnce(async()=>Response.json({error:'native_agent_transport_unconfirmed'},{status:429}));
      await expect(resolveNativeAgentHost(env,{investigation:true})).rejects.toThrow('native_agent_investigation_waiting_resources');
      await expect(resolveNativeAgentHost(env,{investigation:true})).rejects.toThrow('native_agent_investigation_service_unavailable');
    });
  }finally{fetcher.mockRestore();}
});
