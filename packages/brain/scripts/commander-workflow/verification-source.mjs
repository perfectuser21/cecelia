import {managedContext} from './managed-resource-binding.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {canonical,digest} from '../../src/orchestrator/commander-decision.js';

const roles=['order','delivery','readback','review'];
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const text=value=>typeof value==='string'&&value.length>0&&value===value.trim();
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function check(valid,reason){
 if(!valid)throw Error('foundation_worker_verification_source_'+reason);
}

async function registration(brainUrl,pin){
 const token=process.env.CECELIA_INTERNAL_TOKEN;
 check(text(token),'token');
 let response;
 try{
  const base=new URL(brainUrl);
  check(!base.username&&!base.password&&!base.search&&!base.hash&&base.pathname==='/'&&
   (base.protocol==='https:'||base.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(base.hostname)),'url');
  const url=new URL('/api/brain/workflow-authoring/shared-activities/verification',base);
  const res=await fetch(url,{method:'GET',headers:{'X-Internal-Token':token},redirect:'error',signal:AbortSignal.timeout(15000)});
  check(res.ok&&!res.redirected,'response');
  const body=await res.text();
  check(Buffer.byteLength(body)<=1024*1024,'size');
  response=canonical(JSON.parse(body));
 }catch{check(false,'registry');}
 const {registry,binding}=response??{};
 check(object(pin)&&equal(pin,binding)&&registry?.status==='active'&&registry.activity_key==='verification','binding');
 const {contract,version,id,current_definition_version_id,contract_sha256,files}=registry;
 check(uuid(id)&&uuid(version?.id)&&current_definition_version_id===version.id&&version.activity_id===id&&
  version.payload?.activity_id===id&&version.contract_sha256===contract_sha256&&equal(version.payload.contract,contract)&&
  contract?.key==='verification'&&digest(contract)===contract_sha256&&equal(contract.files,files)&&object(files)&&
  equal(pin,{activity_id:id,version_id:version.id,skill_id:contract.skill_id,version:contract.version,
   revision:contract.revision,contract_sha256,entry:contract.entry,files}),'registration');
 return {registry,binding};
}

function readOnly(filename,stat,owner){
 check(stat.uid===owner&&stat.uid!==process.getuid()&&!(stat.mode&0o022),'owner');
 try{fs.accessSync(filename,fs.constants.W_OK);}
 catch(error){if(['EACCES','EPERM','EROFS'].includes(error.code))return;}
 check(false,'writable');
}

// 从根目录逐层检查，避免可写父目录替换树；允许系统临时目录的粘滞位保护。
function protectedDirectory(directory,owner){
 check(text(directory)&&path.isAbsolute(directory)&&path.resolve(directory)===directory&&directory!=='/','path');
 let current='/';
 for(const name of directory.slice(1).split('/')){
  current=path.join(current,name);
  const stat=fs.lstatSync(current);
  check(stat.isDirectory(),'directory');
  if(current!==directory&&stat.uid===0&&(stat.mode&0o1000))continue;
  readOnly(current,stat,current!==directory&&stat.uid===0?0:owner);
 }
}

function readBytes(filename,owner){
 const stat=fs.lstatSync(filename);
 check(stat.isFile()&&stat.nlink===1&&stat.size<=16*1024*1024,'file');
 if(owner!==undefined)readOnly(filename,stat,owner);
 const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
  const actual=fs.fstatSync(fd);
  check(actual.dev===stat.dev&&actual.ino===stat.ino&&actual.nlink===1&&actual.size===stat.size,'changed');
  const bytes=fs.readFileSync(fd);
  check(bytes.length===stat.size&&actual.mtimeMs===fs.fstatSync(fd).mtimeMs,'changed');
  return bytes;
 }finally{fs.closeSync(fd);}
}

function originals(source,identity){
 if(source.mode==='managed'){
  check(!Object.hasOwn(source,'originals_root')&&!Object.hasOwn(source,'originals_uid'),'mode');
  return {mode:'managed',fromPacket(packet){
   check(object(packet),'packet');
   const data=canonical(packet);
   const keys=['object','order','delivery','readback'];
   if(data.object?.refs?.review!=='')keys.push('review');
   check(equal(Object.keys(data).sort(),keys.sort())&&keys.every(key=>object(data[key])),'packet');
   return originalReader(identity,(_,role)=>data[role]);
  }};
 }
 check(source.mode===undefined||source.mode==='file','mode');
 const {originals_root:root,originals_uid:owner=0}=source;
 check(Number.isSafeInteger(owner)&&owner>=0&&owner!==process.getuid(),'owner');
 protectedDirectory(root,owner);
 const {id,run_id,tenant_id}=identity;
 return originalReader(identity,(phase,role)=>{
  const directory=path.join(root,tenant_id,id,run_id,phase);
  try{
   protectedDirectory(directory,owner);
   return canonical(JSON.parse(readBytes(path.join(directory,role+'.json'),owner)));
  }catch{check(false,'original');}
 });
}

function originalReader(identity,read){
 const {id,run_id}=identity;
 const snapshots=new Map();
 function load(context,role){
  const phase=context?.instance_key;
  check(context?.task_id===id&&context.run_id===run_id&&typeof phase==='string'&&/^[a-z][a-z0-9_-]{0,99}$/.test(phase),'context');
  const record=read(phase,role);
  check(object(record)&&record.phase===phase&&Object.entries(identity).every(([k,v])=>record[k]===v),'identity');
  return record;
 }
 return {
  async expectedObject(context){
   const record=load(context,'object');
   check(text(record.object_id)&&object(record.refs)&&Object.keys(record.refs).length===roles.length,'object');
   const refs=roles.map(role=>record.refs[role]);
   check(refs.every((ref,i)=>text(ref)||(i===3&&ref===''))&&new Set(refs).size===roles.length,'refs');
   snapshots.set(record.phase,record);
   return record.object_id;
  },
  async resolvePointers(context,mapped){
   const record=load(context,'object');
   check(equal(record,snapshots.get(record.phase)),'snapshot');
   const pointers=Object.fromEntries(roles.map(role=>[record.phase+'_'+role,record.refs[role]]));
   check(mapped===undefined||equal(mapped,pointers),'pointers');
   return pointers;
  },
  async fetchOriginal(role,ref,context){
   check(roles.includes(role)&&text(ref),'role');
   const expected=snapshots.get(context?.instance_key);
   check(expected?.refs[role]===ref&&equal(load(context,'object'),expected),'reference');
   const record=load(context,role);
   check(record.object_id===expected.object_id&&record.role===role&&record.ref===ref,'record');
   return record;
  }
 };
}

// 查询模板仅来自 Worker 配置。业务输入只能提供一个对象值，不能选择连接或 SQL。
export function managedReaders(config,job,workflow){
 const rules=config.verification_source.reads;
 const key=job.managed_binding?.key;
 if(!key||!Object.hasOwn(rules??{},workflow)||!Object.hasOwn(rules[workflow],key))return;
 const {profile,schema,scope,queries}=rules[workflow][key];
 const context=managedContext(job,config);
 const db=context[profile];
 check(context.tenant_id===job.tenant_id&&db?.schema===schema&&text(schema)&&text(db.line_key)
  &&Array.isArray(db.workflows)&&db.workflows.includes(workflow),'binding');
 const ids=scope.reduce((v,k)=>Object.hasOwn(v??{},k)?v[k]:undefined,job.input);
 if(!Array.isArray(ids)||ids.length!==1||!text(ids[0]))return;
 const params=[ids[0],job.task_id,job.run_id,db.line_key];
 return Object.fromEntries(Object.entries(queries).map(([phase,sql])=>{
  check(/^SELECT\s/i.test(sql)&&!sql.includes(';')&&params.every((_,i)=>sql.includes('$'+(i+1))),'query');
  return [phase,()=>readRows(db.database,sql,params)];
 }));
}

async function readRows(file,sql,params){
 const {default:pg}=await import('pg');
 let client;
 try{
  const stat=fs.lstatSync(file);
  check(stat.uid===process.getuid()&&!(stat.mode&0o077)&&stat.size<=65536,'profile');
  const {DATABASE_URL}=JSON.parse(readBytes(file));
  const url=new URL(DATABASE_URL);
  check(['postgres:','postgresql:'].includes(url.protocol),'profile');
  url.searchParams.set('options','-c statement_timeout=5000 -c default_transaction_read_only=on');
  client=new pg.Client({connectionString:url.href,connectionTimeoutMillis:5000,query_timeout:6000});
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const {rows}=await client.query(sql,params);
  await client.query('ROLLBACK');
  return rows;
 }catch{check(false,'read');}
 finally{if(client)await client.end().catch(()=>{});}
}

export async function loadVerificationSource(config,job){
 const source=config.verification_source;
 if(source===undefined)return;
 check(Array.isArray(source?.workflow_keys)&&source.workflow_keys.length>0&&source.workflow_keys.every(text),'configuration');
 const {machine_id,tenant_id,task_id:id,run_id}=job;
 const prefix=config.machine_id+'/';
 check(machine_id===config.machine_id&&text(job.release?.target)&&job.release.target.startsWith(prefix),'target');
 const workflow_key=job.release.target.slice(prefix.length);
 if(!source.workflow_keys.includes(workflow_key))return;
 const revision=job.runtime?.profile_ref?.revision;
 check(text(tenant_id)&&tenant_id.length<=200&&!/[\x00-\x1f/\\]/.test(tenant_id)&&!['.','..'].includes(tenant_id)
  &&uuid(id)&&uuid(run_id)&&typeof revision==='string'&&/^[a-f0-9]{40}$/.test(revision),'identity');
 const store=originals(source,{tenant_id,id,run_id,workflow_key,revision});
 const bytes=readBytes(path.join(config.bundle_root,'bundle.json'));
 check(createHash('sha256').update(bytes).digest('hex')===source.bundle_sha256,'bundle');
 const {source_origins,components}=JSON.parse(bytes);
 check(object(source_origins),'origins');
 const registered=await registration(config.brain_url,source.binding);
 return {...registered,source_origins,...store,...(store.mode==='managed'?{sharedComponents:components,readers:managedReaders(config,job,workflow_key)}:{})};
}
