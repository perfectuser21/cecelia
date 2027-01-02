import {VerificationRejection} from './verification-channel.mjs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import {parse} from 'acorn';
import {canonical,digest} from '../../src/orchestrator/commander-decision.js';

const roles=['order','delivery','readback','review'];
const identifier=/^[a-z][a-z0-9_-]{0,99}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function requireHost(ok,reason){
 if(!ok)throw Error('foundation_worker_verification_'+reason);
}

function registration(registry,plan,binding){
 const {id,status,activity_key,current_definition_version_id,contract_sha256,contract,version,files}=registry;
 requireHost(status==='active'&&uuid.test(id)&&uuid.test(version?.id)&&version.id===current_definition_version_id
  &&version.activity_id===id&&version.payload?.activity_id===id,'registration');
 requireHost(contract_sha256===digest(contract)&&version.contract_sha256===contract_sha256&&(version.payload.contract_sha256===undefined||version.payload.contract_sha256===contract_sha256)
  &&digest(version.payload.contract)===contract_sha256&&digest(contract.files)===digest(files)
  &&activity_key===contract.key&&contract.key===plan.key&&contract.entry===plan.entry
  &&/^\d+\.\d+\.\d+$/.test(contract.version),'contract');
 const expected={activity_id:id,version_id:version.id,skill_id:contract.skill_id,version:contract.version,
  revision:contract.revision,contract_sha256,entry:contract.entry,files};
 requireHost(uuid.test(contract.skill_id)&&/^[a-f0-9]{40}$/.test(contract.revision)
  &&binding&&digest(binding)===digest(expected),'binding');
 const match=/^([a-zA-Z0-9_./-]+\.mjs)#runActivity$/.exec(contract.entry);
 requireHost(match&&Object.hasOwn(files,match[1])&&Object.keys(files).length<=64,'entry');
 return match[1];
}

// 只允许冻结模块之间的相对导入与 Node 内置模块。源文件也可被同版模块作为数据读取。
function checkImports(file,bytes,files){
 const ast=parse(bytes.toString('utf8'),{ecmaVersion:'latest',sourceType:'module'});
 function visit(node){
  if(!node||typeof node!=='object')return;
  requireHost(node.type!=='ImportExpression','dynamic_import');
  if(['ImportDeclaration','ExportAllDeclaration','ExportNamedDeclaration'].includes(node.type)&&node.source){
   const name=node.source.value;
   if(!name.startsWith('node:'))requireHost(/^\.\.?\/[a-zA-Z0-9_./-]+\.mjs$/.test(name)
    &&Object.hasOwn(files,path.posix.join(path.posix.dirname(file),name)),'dependency');
  }
  for(const child of Object.values(node))visit(child);
 }
 visit(ast);
}

function validateInstances(plan,keys,input){
 let last=-1;
 const names=new Set();
 requireHost(Array.isArray(plan.instances)&&plan.instances.length>0,'instances');
 for(const {key,activity_key,after,scope,input_mapping} of plan.instances){
  const end=keys.indexOf(after);
  requireHost(typeof key==='string'&&identifier.test(key)&&!names.has(key)&&activity_key===plan.key&&end>last
   &&digest(scope)===digest(keys.slice(0,end+1)),'instance');
  last=end;names.add(key);
  for(const role of roles){
   const field=key+'_'+role;
   requireHost(input_mapping?.[role]==='$input.'+field&&!Object.hasOwn(input,field),'mapping');
  }
 }
}

function bindPointers(mapping,values,used){
 const pointers={},refs=new Set();
 for(const role of roles){
  const field=mapping[role].slice('$input.'.length);
  requireHost(values&&Object.hasOwn(values,field),'pointer');
  const ref=values[field];
  if(role!=='review'||ref!==''){
   requireHost(typeof ref==='string'&&ref.trim()&&ref.trim()===ref&&!used.has(digest(ref))&&!refs.has(ref),'pointer');
   refs.add(ref);
  }
  pointers[role]=ref;
 }
 return pointers;
}

function verifyOrigins(origins,revision,contract){
 let repository;
 for(const [file,sha] of Object.entries(contract.files)){
  const source=origins?.[revision+':'+file];
  requireHost(source&&source.path===file&&source.revision===contract.revision&&source.digest==='sha256:'+sha
   &&typeof source.repo==='string'&&/^[\w.-]+\/[\w.-]+$/.test(source.repo)
   &&(!repository||source.repo===repository),'source');
  repository=source.repo;
 }
}

// 业务对象由受信宿主确定，执行范围由冻结流程确定，不能仅要求三份原件互相一致。
function checkEnvelope(record,expected){
 for(const [key,value] of Object.entries(expected)){
  requireHost(isDeepStrictEqual(record[key],value),'envelope');
  for(const fields of [record.expected,record.output]){
   if(fields&&Object.hasOwn(fields,key))requireHost(isDeepStrictEqual(fields[key],value),'output');
  }
 }
}

export function prepareVerificationHost({host,verified,workflow,keys,job,stage}){
 const plans=[];
 for(const [file,bytes] of verified){
  if(path.basename(file)!=='activity-methods.json')continue;
  const methods=JSON.parse(bytes.toString('utf8'));
  if(methods.workflow_key===workflow&&methods.verification)plans.push(methods.verification);
 }
 const managed=host?.mode==='managed';
 const methods=['fetchOriginal','resolvePointers','expectedObject'];
 requireHost(plans.length===1&&host?.registry&&(managed
  ?typeof host.fromPacket==='function'&&methods.every(name=>!Object.hasOwn(host,name))
  :host.mode===undefined&&!Object.hasOwn(host,'fromPacket')&&methods.every(name=>typeof host[name]==='function')),'configuration');
 const [plan]=plans,registry=canonical(host.registry);
 const {task_id,run_id}=job,revision=job.runtime.profile_ref.revision;
 const entry=registration(registry,plan,host.binding);
 verifyOrigins(host.source_origins,revision,registry.contract);
 validateInstances(plan,keys,job.input);
 const readers=new Map();
 if(host.readers!==undefined){
  requireHost(managed&&host.readers!==null&&typeof host.readers==='object'&&!Array.isArray(host.readers),'reader');
  for(const [key,reader] of Object.entries(host.readers)){
   const index=plan.instances.findIndex(instance=>instance.key===key);
   requireHost(index>=0&&typeof reader==='function','reader');
   readers.set(key,{index,reader});
  }
 }
 const read_keys=Object.freeze(plan.instances.map(instance=>instance.key).filter(key=>readers.has(key)));
 const used=new Set();
 const {directory,recheck}=stage(registry,checkImports);
 let next=0,busy=false;
 async function read(instance_key){
  const registered=readers.get(instance_key);
  requireHost(registered,'reader');
  // 恢复时首次 run 才收到 prior，当前实例由 verificationSession 校验。
  requireHost(!busy&&registered.index>=next,'sequence');
  busy=true;
  try{
   const {reader}=registered;
   const rows=await reader();
   requireHost(Array.isArray(rows)&&rows.length>0&&rows.every(row=>row&&typeof row==='object'&&!Array.isArray(row)),'reader');
   return rows;
  }finally{busy=false;}
 }
 async function run(instance_key,supplied,prior,packet){
  requireHost(managed?supplied===undefined&&packet!=null:packet===undefined,'mode');
  if(!busy&&!next&&prior!==undefined){
   requireHost(Array.isArray(prior)&&prior.length<plan.instances.length&&prior.every(row=>
    Array.isArray(row)&&[3,4].includes(row.length)&&row.every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h)))
    &&new Set(prior.flat()).size===prior.flat().length,'recovery');
   next=prior.length;
   for(const h of prior.flat())used.add(h);
  }
  const binding=plan.instances[next];
  requireHost(!busy&&binding&&binding.key===instance_key,'sequence');
  busy=true;
  try{
   const {fetchOriginal,resolvePointers,expectedObject}=managed?host.fromPacket(packet):host;
   recheck();
   const module=await import(pathToFileURL(path.join(directory,entry)).href);
   requireHost(module.verificationVersion===registry.contract.version&&typeof module.runActivity==='function','version');
   const records=new Map();
   const context=Object.freeze({task_id,run_id,instance_key});
   const object_id=await expectedObject(context);
   requireHost(typeof object_id==='string'&&object_id.trim()&&object_id===object_id.trim(),'object');
   const envelope={object_id,workflow_key:workflow,scope:binding.scope,revision};
   const mapped=supplied&&Object.fromEntries(roles.map(role=>[binding.input_mapping[role].slice(7),supplied[role]]));
   const pointers=bindPointers(binding.input_mapping,await resolvePointers(context,mapped),used);
   requireHost(!supplied||isDeepStrictEqual(pointers,supplied),'pointer');
   for(const [role,ref] of Object.entries(pointers)){
    if(!ref)continue;
    const record=structuredClone(await fetchOriginal(role,ref,context));
    requireHost(record?.ref===ref&&record.run_id===run_id
     &&(role==='review'||(record.id===task_id&&record.phase===instance_key)),'original');
    checkEnvelope(record,envelope);
    records.set(role,record);
   }
   const result=await module.runActivity({...pointers},(role,ref)=>{
    if(records.has(role)&&pointers[role]===ref)return structuredClone(records.get(role));
   });
   if(result?.verdict!=='PASS')throw new VerificationRejection(result);
   requireHost(result.formal_release===false&&result.missing?.length===0
    &&result.differences?.length===0&&/^[a-f0-9]{64}$/.test(result.evidence_sha256),'rejected');
   for(const ref of Object.values(pointers))if(ref)used.add(digest(ref));
   next++;
   return result;
  }finally{busy=false;}
 }
 return Object.freeze({instances:structuredClone(plan.instances),binding_sha256:digest(host.binding),...(managed?{mode:'managed',read_keys,read}:{}),run});
}
