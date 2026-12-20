// 只有本机受管配置可提供适配器。运行期间只续当前版本，失去所有权后绝不重新认领。
import {loadResourceAdapter} from './resource-adapter.mjs';

const intervalMs=60_000;
function observe(scope,status){
 console.info(JSON.stringify({event:'foundation_resource_lease',task_id:scope.task_id,run_id:scope.run_id,status}));
}

export function prepareLeaseMonitor(config,manifest){
 const {run,profile}=manifest;
 const ref=config.resource_lease_adapter;
 const assignment=profile.managed_resource_assignment;
 if(ref===undefined||!assignment)return;
 const {task_id,run_id}=run;
 const deadline=run.cleanup_deadline_ms ?? run.deadline_ms;
 const device_name=assignment.device_binding?.device_name;
 if(assignment.task_id!==task_id||assignment.run_id!==run_id||assignment.machine_id!==config.machine_id||
    !device_name||!Number.isSafeInteger(deadline))throw Error('foundation_resource_identity_invalid');
 const adapter=loadResourceAdapter(ref,config);
 const scope={schema:'resource-lease-tick/v1',task_id,run_id,device_name};
 const endpoint=new URL('/api/brain/device-locks',config.brain_url);
 return function start(){
  const controller=new AbortController();
  const {signal}=controller;
  let version,timer,active,held=false,last;
  function report(status){
   if(status!==last||status==='renewed')observe(scope,status);
   last=status;
  }
  async function tick(){
   if(signal.aborted||Date.now()>=deadline)return;
   try{
    const response=await fetch(endpoint,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
    if(!response.ok)throw Error('unavailable');
    const data=await response.json();
    if(data?.success!==true||!Array.isArray(data.locks))throw Error('invalid');
    const rows=data.locks.filter(x=>x.device_name===device_name);
    const row=rows[0];
    const until=Math.min(deadline,Date.parse(row?.expires_at));
    if(signal.aborted)return;
    if(rows.length>1)return report('review');
    if(!row?.locked_by){
     if(version!==undefined)return report('central_released');
    }else if(row.locked_by!==task_id||row.expired!==false||!Number.isFinite(until)||until<=Date.now()||
       typeof row.lease_version!=='string'||!row.lease_version||version!==undefined&&version!==row.lease_version){
     return report('review');
    }else{
     version=row.lease_version;
     const status=await adapter({...scope,valid_until_ms:until},signal);
     if(signal.aborted)return;
     if(status==='review')return report('review');
     if(status==='absent'&&held)return report('local_released');
     held=status==='held'||status==='renewed';
     report(status);
    }
   }catch{
    if(!signal.aborted)report('unverified');
   }
   if(!signal.aborted&&Date.now()+intervalMs<deadline){
    timer=setTimeout(()=>{active=tick();},intervalMs);
    timer.unref();
   }
  }
  active=tick();
  return async()=>{clearTimeout(timer);controller.abort();await active;};
 };
}
