import {randomUUID} from 'node:crypto';
import {actionIdentity,digest} from '../../src/orchestrator/commander-decision.js';

const name='verify_workflow_instance';
const fields=['instance_key','order','delivery','readback','review'];
const protocol='foundation_verification_v1';
const hash=/^[a-f0-9]{64}$/;
const need=ok=>{if(!ok)throw Error('workflow_parent_verification_required');};

export function verificationTool(instances){
 return {type:'function',name,description:'仅主线程调用。按冻结顺序核验本单当前实例。只传原件引用，无语义复核时 review 传空字符串。',
  inputSchema:{type:'object',properties:{instance_key:{type:'string',enum:instances.map(i=>i.key)},
   ...Object.fromEntries(fields.slice(1).map(k=>[k,{type:'string'}]))},required:fields,additionalProperties:false}};
}
export function verificationPrompt(instances){
 return '\n必须按顺序执行核验。'+instances.map(i=>'完成 '+i.after+' 后核验 '+i.key).join('，')+
  '。主线程调用 '+name+'，只传 instance_key 和受信原单、交件、独立读回、语义复核的指针 order、delivery、readback、review。无语义复核时 review 传空字符串。未通过不得继续依赖动作或报告完成。\n';
}
function checkArgs(args){
 need(args&&Object.keys(args).length===fields.length&&fields.every(k=>Object.hasOwn(args,k)&&typeof args[k]==='string'
  &&args[k].length<=2048&&args[k].trim()===args[k]&&(k==='review'||args[k])));
}
export async function toolResponse(verification,threadId,params){
 try{
  need(threadId&&threadId===params?.threadId&&params.tool===name&&params.namespace==null);
  checkArgs(params.arguments);
  const receipt=await verification.call(params.arguments);
  return {success:true,contentItems:[{type:'inputText',text:JSON.stringify(receipt)}]};
 }catch{
  return {success:false,contentItems:[{type:'inputText',text:'核验未通过。请核实当前实例及独立原件，停止依赖动作。'}]};
 }
}

// 子进程独享的 Node IPC。不向模型开放文件路径、取证接口或通用 RPC。
export function serveVerification(child,verification){
 child.on('message',async message=>{
  if(message?.type!==protocol||!child.connected)return;
  const {id,args,prior}=message;
  let evidence;
  try{
   checkArgs(args);
   const {instance_key,...refs}=args;
   const result=await verification.run(instance_key,refs,prior);
   if(result.verdict==='PASS')evidence=result.evidence_sha256;
  }catch{/* 原件、内部报错和回调细节不回传给模型。 */}
  if(child.connected)child.send({type:protocol,id,evidence},()=>{});
 });
}

function requestVerification(args,prior,deadline,channel){
 return new Promise((resolve,reject)=>{
  need(channel.connected&&Date.now()<deadline);
  const id=randomUUID();
  const timer=setTimeout(failed,Math.min(deadline-Date.now(),60000));
  function cleanup(){
   clearTimeout(timer);
   channel.off('message',receive);
   channel.off('disconnect',failed);
  }
  function failed(){cleanup();reject(Error('workflow_parent_verification_unavailable'));}
  function receive(response){
   if(response?.type!==protocol||response.id!==id)return;
   if(!hash.test(response.evidence))return failed();
   cleanup();resolve(response.evidence);
  }
  channel.on('message',receive);
  channel.once('disconnect',failed);
  channel.send({type:protocol,id,args,prior},error=>{if(error)failed();});
 });
}

// 持久动作账只记录一次已验收的摘要，原件指针和正文均不写入。恢复时按本单运行身份查回。
export async function verificationSession({plan,run,store,verify,channel=process}){
 const {instances}=plan;
 const identity=key=>actionIdentity(run,'@verification:'+key,{runtime_revision:run.runtime_revision,plan});
 const receipts=new Map();
 let busy=false;
 for(const {key} of instances){
  const row=await store.lookup(identity(key));
  if(!row)break;
  const receipt=row.result;
  need(row.state==='settled'&&row.deadline_ms===run.deadline_ms&&receipt?.verdict==='PASS'
   &&receipt.instance_key===key&&hash.test(receipt.evidence_sha256)&&hash.test(receipt.request_sha256)
   &&Array.isArray(receipt.refs)&&receipt.refs.every(h=>hash.test(h)));
  receipts.set(key,receipt);
 }
 async function call(args){
  checkArgs(args);
  need(!busy&&Date.now()<run.deadline_ms);
  busy=true;
  try{
   await verify();
   const key=args.instance_key,request_sha256=digest(args);
   const previous=receipts.get(key);
   if(previous){
    need(previous.request_sha256===request_sha256);
    return {instance_key:key,verdict:'PASS',evidence_sha256:previous.evidence_sha256};
   }
   need(instances[receipts.size]?.key===key);
   const prior=[...receipts.values()].map(r=>r.refs);
   const evidence_sha256=await requestVerification(args,prior,run.deadline_ms,channel);
   await verify();
   need(Date.now()<run.deadline_ms);
   const receipt={instance_key:key,verdict:'PASS',evidence_sha256};
   const refs=fields.slice(1).map(k=>args[k]).filter(Boolean).map(ref=>digest(ref));
   const id=identity(key);
   need((await store.reserve(id,{deadline_ms:run.deadline_ms})).created);
   const saved=await store.settle(id,{...receipt,request_sha256,refs});
   receipts.set(key,saved);
   return receipt;
  }finally{busy=false;}
 }
 return {instances,call,requireComplete(){need(!busy&&receipts.size===instances.length);}};
}
