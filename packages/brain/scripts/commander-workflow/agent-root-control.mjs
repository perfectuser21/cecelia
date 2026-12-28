import {isDeepStrictEqual as equal} from 'node:util';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {Socket} from 'node:net';
import processState from '../../src/orchestrator/activity-supervisor-state.cjs';

const protocol='foundation-agent-root/v1';
const maxReply=4096;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const birthPattern=/^darwin:(\d+):(\d+)$/;

function invalid(message='workflow_agent_root_control_invalid') {
  return Error(message);
}

function processStart(pid) {
  const match=birthPattern.exec(processState.processBirth(pid)??'');
  if(!match)throw invalid('workflow_agent_root_identity_unavailable');
  return (BigInt(match[1])*1000000n+BigInt(match[2])).toString();
}

function sendRequest(socket,op,data,timeoutMs=3000) {
  const replyLimit=['readback','phase_readback'].includes(op)?32768:maxReply;
  const request_id=randomUUID();
  return new Promise((resolve,reject)=>{
    let payload=Buffer.alloc(0);
    let settled=false;
    const timer=setTimeout(()=>finish(invalid('workflow_agent_root_control_timeout')),timeoutMs);
    const onClose=()=>finish(invalid('workflow_agent_root_control_closed'));
    function finish(error,result) {
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      socket.pause();
      socket.removeListener('close',onClose);
      socket.removeListener('data',onData);
      if(error){socket.destroy();reject(error);}
      else resolve(result);
    }
    function onData(chunk) {
      if(payload.length+chunk.length>replyLimit)return finish(invalid());
      payload=Buffer.concat([payload,chunk]);
      const newline=payload.indexOf(10);
      if(newline<0)return;
      let reply;
      try{reply=JSON.parse(payload.subarray(0,newline).toString('utf8'));}
      catch{return finish(invalid());}
      if(newline!==payload.length-1||reply?.protocol!==protocol||reply.request_id!==request_id
        ||reply.ok!==true&&!(op==='phase_readback'&&reply.ok===false)
        ||op==='register'&&(typeof reply.generation!=='string'||!uuid.test(reply.generation)))return finish(invalid());
      return finish(undefined,reply);
    }
    socket.once('close',onClose);
    socket.on('data',onData);
    socket.resume();
    socket.write(JSON.stringify({protocol,op,request_id,...data})+'\n',error=>{
      if(error)finish(invalid('workflow_agent_root_control_closed'));
    });
  });
}

export function openAgentRootControl(rawScope,run,{fd=3,startOf=processStart}={}) {
  if(rawScope===undefined)return undefined;
  let scope;
  try{scope=JSON.parse(rawScope);}
  catch{throw invalid();}
  const {task_id,run_id,tenant_id,machine_id}=scope??{};
  if(typeof task_id!=='string'||!uuid.test(task_id)||task_id!==run.task_id
    ||typeof run_id!=='string'||!uuid.test(run_id)||run_id!==run.run_id
    ||typeof tenant_id!=='string'||!tenant_id.trim()||tenant_id.length>200
    ||typeof machine_id!=='string'||!/^[\w.-]{1,100}$/.test(machine_id)
    ||!fs.fstatSync(fd).isSocket())throw invalid();
  const native_host_pid=process.pid,native_host_birth=startOf(native_host_pid);
  const socket=new Socket({fd,readable:true,writable:true});
  socket.on('error',()=>socket.destroy());
  if(socket.remoteFamily!==undefined||socket.localFamily!==undefined){
    socket.destroy();
    throw invalid();
  }
  let activeGeneration,releasedGeneration,pendingPhase,changing=false;
  return {
    async registerAgentRoot(root_pid) {
      if(activeGeneration||changing)throw invalid();
      const root_birth=startOf(root_pid);
      changing=true;
      releasedGeneration=undefined;
      const {generation}=await sendRequest(socket,'register',{
        task_id,run_id,tenant_id,machine_id,native_host_pid,native_host_birth,root_pid,root_birth,
      });
      changing=false;
      activeGeneration=generation;
      return async()=>{
        if(generation!==activeGeneration)throw invalid();
        activeGeneration=undefined;
        changing=true;
        // 同一控制连接上的读回与撤权不能交错消费回复。
        if(pendingPhase)await pendingPhase.catch(()=>{});
        await sendRequest(socket,'revoke',{run_id,generation});
        releasedGeneration=generation;
        changing=false;
      };
    },
    async phaseReadback(phase,deadlineMs,observations) {
      const remaining=deadlineMs-Date.now(),generation=activeGeneration;
      if(!generation||!observations?.delivery||!observations.readback||pendingPhase||!Number.isSafeInteger(remaining)||remaining<=0||
         typeof phase!=='string'||!/^[a-z][a-z0-9_-]{0,99}$/.test(phase))
        throw invalid('workflow_agent_root_phase_unavailable');
      pendingPhase=sendRequest(socket,'phase_readback',{task_id,run_id,generation,phase,observations},Math.min(remaining,15000));
      try{
        const {ok,data}=await pendingPhase;
        const object=data?.object;
        if(!ok||generation!==activeGeneration||object?.id!==task_id||object.run_id!==run_id||
           object.tenant_id!==tenant_id||object.phase!==phase||
           ['delivery','readback'].some(role=>data[role]?.actor!==observations[role].thread||
             data[role]?.at!==observations[role].at||!equal(data[role]?.originals,observations[role].checks))||
           data.readback?.proof!==observations.readback.proof||data.readback?.query!==observations.readback.query)throw invalid('workflow_agent_root_phase_invalid');
        return data;
      }finally{pendingPhase=undefined;}
    },
    async readback(deadlineMs) {
      const remaining=deadlineMs-Date.now();
      if(!releasedGeneration||!Number.isSafeInteger(remaining)||remaining<=0)
        throw invalid('workflow_agent_root_readback_unavailable');
      const generation=releasedGeneration;
      releasedGeneration=undefined;
      const {data}=await sendRequest(socket,'readback',{task_id,run_id,generation},Math.min(remaining,15000));
      if(data?.task_id!==task_id||data.run_id!==run_id||data.verified!==true||!Array.isArray(data.evidence))
        throw invalid('workflow_agent_root_readback_invalid');
      return data;
    },
    close:()=>socket.destroy(),
  };
}
