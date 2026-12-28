import {afterEach,expect,it} from 'vitest';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {createConnection,createServer} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const moduleUrl=new URL('../agent-root-control.mjs',import.meta.url).href;
const protocol='foundation-agent-root/v1';
let cleanups=[];
afterEach(async()=>{
  for(const cleanup of cleanups.reverse())await cleanup();
  cleanups=[];
});

async function privateConnection(reply) {
  const directory=realpathSync(mkdtempSync(path.join(os.tmpdir(),'foundation-root-')));
  cleanups.push(()=>rmSync(directory,{recursive:true,force:true}));
  const endpoint=path.join(directory,'control');
  const observed=[];
  const server=createServer(socket=>{
    let input='';
    socket.setEncoding('utf8');
    socket.on('data',data=>{
      input+=data;
      for(let end=input.indexOf('\n');end>=0;end=input.indexOf('\n')){
        const request=JSON.parse(input.slice(0,end));
        input=input.slice(end+1);
        observed.push(request);
        socket.write(JSON.stringify(reply(request))+'\n');
      }
    });
  });
  server.listen(endpoint);
  await once(server,'listening');
  cleanups.push(()=>new Promise(resolve=>server.close(resolve)));
  const socket=createConnection(endpoint);
  await once(socket,'connect');
  socket.pause();
  socket._handle.readStop();
  cleanups.push(()=>socket.destroy());
  return {fd:socket._handle.fd,observed};
}

it('allows a single private readback only after root revocation, and rejects a mismatched response',async()=>{
  const generation=randomUUID();
  let wrong=false;
  const {fd,observed}=await privateConnection(request=>({
    protocol,request_id:wrong?randomUUID():request.request_id,ok:true,
    ...(request.op==='register'?{generation}:{}),
    ...(request.op==='readback'?{data:{task_id:request.task_id,run_id:request.run_id,verified:true,evidence:[{ref:'fixture'}]}}:{}),
  }));
  const scope={task_id:randomUUID(),run_id:randomUUID(),tenant_id:'fixture-tenant',machine_id:'fixture-host'};
  const source=`
    import {openAgentRootControl} from ${JSON.stringify(moduleUrl)};
    import {spawn} from 'node:child_process';
    import assert from 'node:assert/strict';
    const scope=JSON.parse(process.argv[1]), root=spawn(process.execPath,['-e','setInterval(()=>{},9999)'],{stdio:'ignore'});
    const options=process.platform==='darwin'?{}:{startOf:()=>'1234567890'};
    const control=openAgentRootControl(JSON.stringify(scope),scope,options);
    try{
      const revoke=await control.registerAgentRoot(root.pid);
      await assert.rejects(control.readback(Date.now()+1000),/readback_unavailable/);
      process.stdout.write(String(root.pid));
      await revoke();
      assert.deepEqual(await control.readback(Date.now()+2000),{
        task_id:scope.task_id,run_id:scope.run_id,verified:true,evidence:[{ref:'fixture'}],
      });
      await assert.rejects(control.readback(Date.now()+1000),/readback_unavailable/);
    }finally{
      root.kill();
      control.close();
    }
  `;
  function runChild() {
    const child=spawn(process.execPath,['--input-type=module','-e',source,JSON.stringify(scope)],{stdio:['ignore','pipe','pipe',fd]});
    let stdout='',stderr='';
    child.stdout.on('data',data=>stdout+=data);
    child.stderr.on('data',data=>stderr+=data);
    return {child,read:async()=>({code:(await once(child,'close'))[0],stdout,stderr})};
  }
  const first=runChild(),result=await first.read();
  expect(result).toMatchObject({code:0,stderr:''});
  expect(observed).toHaveLength(3);
  expect(observed[0]).toMatchObject({...scope,protocol,op:'register',
    native_host_pid:first.child.pid,native_host_birth:expect.stringMatching(/^\d+$/),
    root_pid:Number(result.stdout),root_birth:expect.stringMatching(/^\d+$/)});
  expect(observed[1]).toMatchObject({protocol,op:'revoke',generation,run_id:scope.run_id});
  expect(observed[2]).toMatchObject({protocol,op:'readback',generation,task_id:scope.task_id,run_id:scope.run_id});
  expect(new Set(observed.map(x=>x.request_id)).size).toBe(3);

  wrong=true;
  const failed=await runChild().read();
  expect(failed).toMatchObject({code:1,stdout:''});
  expect(failed.stderr).toMatch(/workflow_agent_root_control_invalid/);
  expect(observed).toHaveLength(4);
},10000);


it('the host supervisor starts both sides on a connected unnamed socketpair',async()=>{
  const directory=realpathSync(mkdtempSync(path.join(os.tmpdir(),'foundation-supervisor-')));
  cleanups.push(()=>rmSync(directory,{recursive:true,force:true}));
  const receipt=path.join(directory,'receipt'),config=path.join(directory,'config.json');
  const address='/private/tmp/foundation-business.sock';
  const service='import os,socket,sys; s=socket.socket(fileno=int(sys.argv[-1])); '
    +'assert s.getsockname()==s.getpeername()==""; assert sys.argv[-4]=="--socket"; '
    +'assert "FOUNDATION_AGENT_ROOT_CONTROL_FD" not in os.environ; s.sendall(sys.argv[-3].encode()); s.recv(4096)';
  const worker='import os,socket,sys; s=socket.socket(fileno=int(os.environ["FOUNDATION_AGENT_ROOT_CONTROL_FD"])); '
    +'data=s.recv(4096); assert data.decode()==os.environ["FOUNDATION_BUSINESS_SOCKET"]; open(sys.argv[1],"wb").write(data)';
  writeFileSync(config,JSON.stringify({worker:['/usr/bin/python3','-c',worker,receipt],
    service:['/usr/bin/python3','-c',service],business_socket:address}),{mode:0o600});
  const supervisor=fileURLToPath(new URL('../agent-root-supervisor.py',import.meta.url));
  const child=spawn('/usr/bin/python3',[supervisor,config],{stdio:['ignore','pipe','pipe']});
  let stderr='';
  child.stderr.on('data',data=>stderr+=data);
  expect((await once(child,'close'))[0],stderr).toBe(0);
  expect(readFileSync(receipt,'utf8')).toBe(address);
});

it('仅在本代根进程注册后、撤权前接受阶段读回，拒绝串单并允许原控制通道撤权',async()=>{
  const generation=randomUUID();
  const scope={task_id:randomUUID(),run_id:randomUUID(),tenant_id:'fixture-tenant',machine_id:'fixture-host'};
  const observations={delivery:{thread:randomUUID(),at:1,checks:['a'.repeat(64)]},
    readback:{thread:randomUUID(),at:2,checks:['a'.repeat(64)],proof:'b'.repeat(64),query:'c'.repeat(64)}};
  const {fd,observed}=await privateConnection(request=>{
    const reply={protocol,request_id:request.request_id,ok:true};
    if(request.op==='register')return {...reply,generation};
    if(request.op!=='phase_readback')return reply;
    if(request.phase==='missing')return {...reply,ok:false};
    return {...reply,data:{object:{id:scope.task_id,run_id:request.phase==='wrong'?randomUUID():scope.run_id,
      tenant_id:scope.tenant_id,phase:request.phase},
      delivery:{actor:observations.delivery.thread,at:1,originals:observations.delivery.checks},
      readback:{actor:observations.readback.thread,at:2,originals:observations.readback.checks,
       proof:observations.readback.proof,query:request.phase==='drift'?'d'.repeat(64):observations.readback.query,sample:'x'.repeat(16000)}}};
  });
  const source=`
    import {openAgentRootControl} from ${JSON.stringify(moduleUrl)};
    import assert from 'node:assert/strict';
    const scope=JSON.parse(process.argv[1]);
    const control=openAgentRootControl(JSON.stringify(scope),scope,{startOf:()=>'12345'});
    const read=phase=>control.phaseReadback(phase,Date.now()+3000,${JSON.stringify(observations)});
    try {
      await assert.rejects(read('final'),/phase_unavailable/);
      const revoke=await control.registerAgentRoot(process.pid);
      await assert.rejects(read('../final'),/phase_unavailable/);
      await assert.rejects(read('drift'),/phase_invalid/);
      await assert.rejects(read('wrong'),/phase_invalid/);
      await assert.rejects(read('missing'),/phase_invalid/);
      assert.equal((await read('final')).readback.sample.length,16000);
      await revoke();
      await assert.rejects(read('final'),/phase_unavailable/);
    } finally {control.close();}
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',source,JSON.stringify(scope)],{stdio:['ignore','ignore','inherit',fd]});
  expect((await once(child,'close'))[0]).toBe(0);
  expect(observed.map(r=>r.op)).toEqual(['register','phase_readback','phase_readback','phase_readback','phase_readback','revoke']);
  expect(observed[4]).toEqual({protocol,op:'phase_readback',request_id:expect.any(String),generation,
    task_id:scope.task_id,run_id:scope.run_id,phase:'final',observations});
},10000);
