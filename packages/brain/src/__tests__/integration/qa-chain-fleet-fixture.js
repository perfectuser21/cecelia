import {createServer} from 'node:http';
import {createHmac,randomUUID} from 'node:crypto';

// 测试专用 Fleet HTTP 边界；不读取机器上的受保护仓库注册表。
export async function fakeFleet(boundary){
 const token='qa-chain-public-test-token-32-characters',machine='us-mac-m4',repo='perfectuser21/zenithjoy-skills';let mode='running';
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const identity=JSON.parse(Buffer.concat(chunks).toString()),action=req.url.split('/').at(-1);
  if(!['start','inspect'].includes(action)){res.writeHead(404).end();return;}
  const status=action==='start'?'accepted':mode==='running'?'running':'exited';
  const receipt={schema_version:`fleet-coding-qa-${action}/v1`,...identity,status,...(status==='exited'?{exit_code:0,signal:null}:{})};
  if(mode==='wrong')receipt.run_id=randomUUID();
  const signature=mode==='bad'?'0'.repeat(64):createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex');
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({receipt,signature}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const port=server.address().port,realFetch=globalThis.fetch;
 const grants=['managed-coding-registered','managed-coding-registered-qa'].map(profile_id=>({id:profile_id,state:'active',surface:'harness',provider:'codex',account_id:'team6',profile_id,repo_scope:[repo]}));
 const node={id:'test-worker',canonical_id:machine,state:'active',machine_status:'active',endpoints:{worker:`http://127.0.0.1:${port}`},grants};boundary.node=node;boundary.grant=grants[1];
 globalThis.fetch=(url,opts)=>{if(!String(url).startsWith(`http://127.0.0.1:${port}/`))throw Error('network disabled');return realFetch(url,opts);};
 return {node,server,realFetch,token,setMode:value=>mode=value};
}
