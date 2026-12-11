import {createRequire} from 'node:module';
import {createHmac,randomUUID} from 'node:crypto';
import {vi} from 'vitest';
export async function fakeFleet(boundary){
 const {createFleetWorkerServer}=createRequire(import.meta.url)('../../../scripts/fleet-worker/fleet-worker.cjs');
 const token='qa-chain-public-test-token-32-characters',machine='us-mac-m4',repo='perfectuser21/zenithjoy-skills';let mode='running';
 const runner={inspect:vi.fn(async()=>mode==='running'?{status:'running'}:{status:'exited',exit_code:0,signal:null}),start:vi.fn(async()=>({status:'accepted'}))};
 const server=createFleetWorkerServer({machineId:machine,attemptToken:token,potetoQaRunner:runner});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port,realFetch=globalThis.fetch;
 const grants=['managed-coding-registered','managed-coding-registered-qa'].map(profile_id=>({id:profile_id,state:'active',surface:'harness',provider:'codex',account_id:'team6',profile_id,repo_scope:[repo]}));
 const node={id:'test-worker',canonical_id:machine,state:'active',machine_status:'active',endpoints:{worker:`http://127.0.0.1:${port}`},grants};boundary.node=node;boundary.grant=grants[1];
 globalThis.fetch=async(url,opts)=>{if(!String(url).startsWith(`http://127.0.0.1:${port}/`))throw Error('network disabled');const response=await realFetch(url,opts);if(!['bad','wrong'].includes(mode))return response;const envelope=await response.json();if(mode==='bad')envelope.signature='0'.repeat(64);if(mode==='wrong'){envelope.receipt.run_id=randomUUID();envelope.signature=createHmac('sha256',token).update(JSON.stringify(envelope.receipt)).digest('hex');}return Response.json(envelope,{status:response.status});};
 return {node,server,realFetch,token,setMode:value=>mode=value};
}
