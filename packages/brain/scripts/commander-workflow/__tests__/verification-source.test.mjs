import {afterEach,expect,it,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {digest} from '../../../src/orchestrator/commander-decision.js';
import {loadVerificationSource} from '../verification-source.mjs';

const roots=[];
afterEach(()=>{
 vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();
 for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});
});

function fixture(){
 const workflow_key='example',phase='verify_final',revision='a'.repeat(40);
 const task_id=randomUUID(),run_id=randomUUID(),tenant_id='team-a',machine_id='isolated';
 const context={task_id,run_id,instance_key:phase};
 const job={tenant_id,task_id,run_id,machine_id,release:{target:machine_id+'/'+workflow_key},runtime:{profile_ref:{revision}},
  input:{verification_source:{},object_id:'客户提供的对象',verify_final_order:'客户提供的原单'}};
 const id=randomUUID(),vid=randomUUID(),skill_id=randomUUID();
 const files={'workflow-verification/scripts/local.mjs':'8'.repeat(64)};
 const contract={key:'verification',revision,skill_id,version:'2.6.0',entry:'workflow-verification/scripts/local.mjs#runActivity',files};
 const contract_sha256=digest(contract);
 const registry={id,status:'active',activity_key:contract.key,contract,contract_sha256,files,current_definition_version_id:vid,
  version:{id:vid,activity_id:id,contract_sha256,payload:{contract,contract_sha256,activity_id:id}}};
 const binding={activity_id:id,version_id:vid,skill_id,revision,version:contract.version,entry:contract.entry,files,contract_sha256};
 const base=fs.mkdtempSync(path.join(fs.realpathSync('/tmp'),'verification-source-'));roots.push(base);
 const directory=path.join(base,tenant_id,task_id,run_id,phase);
 fs.mkdirSync(directory,{recursive:true,mode:0o755});
 const refs={order:'原单',delivery:'交件',readback:'读回',review:''};
 const expected={id:task_id,tenant_id,run_id,workflow_key,phase,revision,object_id:'可信对象'};
 const write=(key,value)=>fs.writeFileSync(path.join(directory,key+'.json'),JSON.stringify(value));
 write('object',{...expected,refs});
 for(const [role,ref] of Object.entries(refs))if(ref)write(role,{...expected,role,ref});
 const mapped=Object.fromEntries(Object.entries(refs).map(([k,v])=>[phase+'_'+k,v]));
 const bytes=JSON.stringify({source_origins:{trusted:true}});
 fs.writeFileSync(path.join(base,'bundle.json'),bytes);
 const source={workflow_keys:[workflow_key],binding:structuredClone(binding),originals_root:base,originals_uid:process.getuid(),
  bundle_sha256:createHash('sha256').update(bytes).digest('hex')};
 const config={machine_id,brain_url:'http://127.0.0.1:5221',verification_source:source,bundle_root:base};
 vi.stubEnv('CECELIA_INTERNAL_TOKEN','test-only');
 const request=vi.fn(async()=>Response.json({registry,binding}));vi.stubGlobal('fetch',request);
 // 模拟只读挂载中的独立收件用户，文件内容、路径和链接检查走真实文件系统。
 const uid=vi.spyOn(process,'getuid').mockReturnValue(source.originals_uid+1);
 const access=vi.spyOn(fs,'accessSync').mockImplementation(()=>{throw Object.assign(Error(),{code:'EACCES'});});
 return {source,context,config,job,registry,request,uid,access,expected,refs,mapped,directory,write,
  load:()=>loadVerificationSource(config,job)};
}

it('无配置或非目标流程既不访问登记接口也不读取客户输入',async()=>{
 const f=fixture();
 f.source.workflow_keys=['other'];
 expect(await f.load()).toBeUndefined();
 delete f.config.verification_source;
 expect(await f.load()).toBeUndefined();
 expect(f.request).not.toHaveBeenCalled();
});

it('只向受信 Brain 请求冻结版本，按独立原件解析实例和角色',async()=>{
 const f=fixture(),host=await f.load();
 expect(f.request).toHaveBeenCalledTimes(1);
 const [url,options]=f.request.mock.calls[0];
 expect(url.href).toBe('http://127.0.0.1:5221/api/brain/workflow-authoring/shared-activities/verification');
 expect(options).toMatchObject({method:'GET',headers:{'X-Internal-Token':'test-only'},redirect:'error'});
 expect(JSON.stringify(host)).not.toContain('test-only');
 expect(host.source_origins).toEqual({trusted:true});
 expect(await host.expectedObject(f.context)).toBe(f.expected.object_id);
 expect(await host.resolvePointers(f.context,f.mapped)).toEqual(f.mapped);
 for(const role of ['order','delivery','readback']){
  const ref=f.refs[role];
  expect(await host.fetchOriginal(role,ref,f.context)).toEqual({...f.expected,role,ref});
 }
});

it('拒绝非独立 UID、可写树、无租户、错版、错误摘要、外部明文和重定向',async()=>{
 for(const edit of [
  f=>f.uid.mockRestore(),f=>f.access.mockReturnValue(undefined),f=>delete f.job.tenant_id,f=>f.job.tenant_id='../other',
  f=>f.source.binding.version_id=randomUUID(),f=>f.registry.version.payload.activity_id=randomUUID(),
  f=>f.source.bundle_sha256='0'.repeat(64),f=>f.config.brain_url='http://remote.invalid',
  f=>f.request.mockResolvedValue(Response.redirect('https://remote.invalid')),
  f=>f.request.mockRejectedValue(Error('test-only'))
 ]){
  const f=fixture();edit(f);
  await expect(f.load()).rejects.toThrow(/^foundation_worker_verification_source_[a-z]+$/);
  vi.restoreAllMocks();
 }
});

it('拒绝上级目录链接、原件符号链接、硬链接和替换指针',async()=>{
 const f=fixture(),host=await f.load();
 await host.expectedObject(f.context);
 await expect(host.resolvePointers(f.context,{...f.mapped,verify_final_readback:'调包'})).rejects.toThrow(/pointers/);
 const file=path.join(f.directory,'readback.json'),fetch=()=>host.fetchOriginal('readback',f.refs.readback,f.context);
 fs.linkSync(file,file+'.other');
 await expect(fetch()).rejects.toThrow(/original/);
 fs.unlinkSync(file);fs.symlinkSync(file+'.other',file);
 await expect(fetch()).rejects.toThrow(/original/);
 fs.renameSync(f.directory,f.directory+'.other');fs.symlinkSync(f.directory+'.other',f.directory);
 await expect(host.expectedObject(f.context)).rejects.toThrow(/original/);
});

it('拒绝跨任务、跨实例、跨租户、跨运行、跨角色和换对象重放',async()=>{
 const f=fixture(),host=await f.load();
 await host.expectedObject(f.context);
 for(const key of ['task_id','run_id','instance_key']){
  await expect(host.expectedObject({...f.context,[key]:'../other'})).rejects.toThrow(/context/);
 }
 for(const key of ['tenant_id','id','run_id','phase','revision','workflow_key','object_id','role','ref']){
  f.write('order',{...f.expected,role:'order',ref:f.refs.order,[key]:randomUUID()});
  await expect(host.fetchOriginal('order',f.refs.order,f.context)).rejects.toThrow(/identity|record/);
 }
 f.write('object',{...f.expected,refs:{...f.refs,delivery:'替换'}});
 await expect(host.resolvePointers(f.context,f.mapped)).rejects.toThrow(/snapshot/);
});

it('受管原件包按同一租户、实例、角色和独立指针核对，拒绝混入文件配置',async()=>{
 const f=fixture();
 f.source.mode='managed';
 await expect(f.load()).rejects.toThrow(/mode/);
 delete f.source.originals_root;delete f.source.originals_uid;
 const host=await f.load();
 expect(host.mode).toBe('managed');
 expect(host.fetchOriginal).toBeUndefined();
 const packet={object:{...f.expected,refs:f.refs}};
 for(const [role,ref] of Object.entries(f.refs))if(ref)packet[role]={...f.expected,role,ref};
 const check=async data=>{
  const reader=host.fromPacket(data);
  await reader.expectedObject(f.context);
  const pointers=await reader.resolvePointers(f.context);
  for(const [role,ref] of Object.entries(data.object.refs)){
   if(ref)await reader.fetchOriginal(role,pointers[f.context.instance_key+'_'+role],f.context);
  }
  return pointers;
 };
 expect(await check(packet)).toEqual(f.mapped);
 for(const edit of [
  p=>delete p.order,p=>p.review={},p=>p.object.refs.review='缺少复核原件',p=>p.object.refs.order=p.object.refs.delivery,
  p=>p.object.refs.readback='换指针',p=>p.object.tenant_id='other',p=>p.object.id=randomUUID(),
  p=>p.order.run_id=randomUUID(),p=>p.delivery.workflow_key='other',p=>p.readback.phase='other',
  p=>p.order.revision='b'.repeat(40),p=>p.delivery.role='order',p=>p.readback.ref='other',p=>p.order.object_id='other'
 ]){
  const changed=structuredClone(packet);edit(changed);
  await expect(check(changed)).rejects.toThrow(/verification_source/);
 }
 packet.object.refs.review='语义复核';
 packet.review={...f.expected,role:'review',ref:'语义复核'};
 expect(await check(packet)).toEqual({...f.mapped,verify_final_review:'语义复核'});
});

it('只把本单单个对象交给宿主预设只读查询，不接受订单中的查询或跨租户读取',async()=>{
 const f=fixture();
 f.uid.mockRestore();f.access.mockRestore();
 const {source,job,config}=f;
 source.mode='managed';delete source.originals_root;delete source.originals_uid;
 const dir=path.dirname(config.bundle_root);
 const root=fs.mkdtempSync(path.join(dir,'managed-read-'));roots.push(root);
 config.state_root=config.bundle_root;
 const database=path.join(root,'profile');
 fs.writeFileSync(database,JSON.stringify({DATABASE_URL:'postgres://localhost/example'}),{mode:0o600});
 const context={tenant_id:job.tenant_id,records:{database,schema:'example',line_key:'team',workflows:['example']}};
 const bytes=JSON.stringify({machine_id:job.machine_id,schema:'managed-resource-bindings/v1',bindings:{one:{context}}});
 config.managed_resource_source={path:path.join(root,'bindings'),sha256:createHash('sha256').update(bytes).digest('hex')};
 fs.writeFileSync(config.managed_resource_source.path,bytes,{mode:0o600});
 job.managed_binding={tenant_id:job.tenant_id,key:'one'};
 job.input={binding_key:'one',ids:['item'],sql:'delete from records'};
 const sql='SELECT status FROM example.records WHERE id=$1 AND task=$2 AND run=$3 AND team=$4';
 source.reads={example:{one:{profile:'records',schema:'example',scope:['ids'],queries:{verify_final:sql}}}};
 const {default:pg}=await import('pg');
 vi.spyOn(pg.Client.prototype,'connect').mockResolvedValue();
 const end=vi.spyOn(pg.Client.prototype,'end').mockResolvedValue();
 const query=vi.spyOn(pg.Client.prototype,'query').mockResolvedValue({rows:[{status:'ok'}]});
 const host=await f.load();
 expect(Object.keys(host.readers)).toEqual(['verify_final']);
 expect(await host.readers.verify_final()).toEqual([{status:'ok'}]);
 expect(query.mock.calls).toEqual([['BEGIN READ ONLY'],[sql,['item',job.task_id,job.run_id,'team']],['ROLLBACK']]);
 expect(end).toHaveBeenCalledOnce();
 query.mockRejectedValueOnce(Error('private'));
 await expect(host.readers.verify_final()).rejects.toThrow(/^foundation_worker_verification_source_read$/);
 expect(end).toHaveBeenCalledTimes(2);
 for(const ids of [[],['a','b'],[{}]]){
  job.input.ids=ids;
  expect((await f.load()).readers).toBeUndefined();
 }
 job.input.ids=['item'];job.managed_binding.tenant_id='other';
 await expect(f.load()).rejects.toThrow(/invalid|binding/);
 expect(query).toHaveBeenCalledTimes(4);
});
