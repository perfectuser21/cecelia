import {registerRoutingCases} from './workflow-agent-routing.cases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {afterEach, expect, test} from 'vitest';
import {runFoundationWorkerOnce} from '../foundation-worker.mjs';
import {prepareFoundationJob} from '../foundation-worker-bundle.mjs';

const dirs=[];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const agent=model=>({model,default_subagent_model:model+'-child',max_threads:4,instructions:'仅核实本单。'});
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});

function fixture(extra={}){
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agent-bindings-')));
 dirs.push(home);
 const config={machine_id:'fixture',bundle_root:home,state_root:home,codex_command:process.execPath,codex_auth:{home,mode:'api-only'}};
 const repo='test/sample',revision='1'.repeat(40),installed=path.join(home,repo,revision);
 fs.mkdirSync(installed,{recursive:true});
 const contract=JSON.parse(fs.readFileSync(new URL('../operations/hash-challenge/profile-skill.json',import.meta.url))).contract;
 const profile={commander:{provider:'codex'},files:{'SKILL.md':hash('执行')},workflow_agent:{workflow_skill:'SKILL.md'},...extra};
 const text=JSON.stringify({schema_version:1,contract,profile});
 fs.writeFileSync(path.join(installed,'profile.json'),text);
 fs.writeFileSync(path.join(installed,'SKILL.md'),'执行');
 const ref={repo,revision,path:'profile.json',digest:'sha256:'+hash(text)};
 const version={id:randomUUID(),workflow_id:randomUUID(),payload_sha256:hash(text),payload:{key:contract.workflow,activities:[{slot_key:'digest'}]}};
 const components=[{...ref,kind:'code'},{repo,revision,path:'SKILL.md',kind:'skill',digest:'sha256:'+hash('执行')}];
 const release={target:'fixture/'+contract.workflow,payload:{components,workflows:[version]}};
 const definition={workflow_definition_version_id:version.id,workflow_id:version.workflow_id,snapshot_sha256:version.payload_sha256};
 const claim=(run_id=randomUUID(),input={},route={})=>({
   ...route,
   task_id:version.id,run_id,input:{run_tag:run_id,...input},machine_id:config.machine_id,deadline_ms:1700000000000,
   runtime:{kind:'commander-foundation-v1',profile_ref:ref},release,definition
 });
 const prepare=(...args)=>prepareFoundationJob(claim(...args),config).manifest;
 const file=path.join(home,'workflow-agents.json');
 const catalog={schema_version:1,default:'general',agents:{general:agent('base'),reviewer:agent('review'),reader:agent('read')},workflows:{}};
 const save=()=>fs.writeFileSync(file,JSON.stringify(catalog),{mode:0o600});
 return {config,prepare,catalog,file,save,claim,installed,workflow:contract.workflow};
}

test('旧单不改写，新单采用默认档案，已运行任务重放时不重新解析档案',()=>{
 const {prepare,catalog,save,file}=fixture();
 const old=prepare();
 expect(old.profile.agent_selection).toBeUndefined();
 save();
 expect(prepare(old.run.run_id)).toEqual(old);
 const first=prepare();
 expect(first.profile.agent_selection).toEqual({workflow:first.run.contract.workflow,agent:'general',activities:{},agents:{general:agent('base')},catalog_sha256:hash(fs.readFileSync(file))});
 catalog.agents.general=agent('upgrade');save();
 expect(prepare(first.run.run_id)).toEqual(first);
 expect(prepare().profile.agent_selection.agents.general.model).toBe('upgrade');
 fs.unlinkSync(file);
 expect(prepare(first.run.run_id)).toEqual(first);
});
test('显式覆盖主档案和步骤档案，只冻结用到的档案',()=>{
 const {prepare,catalog,save,workflow}=fixture();
 catalog.workflows[workflow]={agent:'reviewer',activities:{digest:'reader'}};save();
 const selected=prepare().profile.agent_selection;
 expect(selected).toMatchObject({agent:'reviewer',activities:{digest:'reader'}});
 expect(selected.agents).toEqual({reviewer:agent('review'),reader:agent('read')});
});
test('远程输入和发布模板不能伪造本机档案',()=>{
 expect(()=>fixture({agent_selection:{}}).prepare()).toThrow(/authority/);
 expect(()=>fixture().prepare(undefined,{agent_selection:{}})).toThrow(/authority/);
});

test('只为具体活动指定档案，主 Agent 仍然继承全局默认',()=>{
 const {prepare,catalog,save,workflow}=fixture();
 catalog.workflows[workflow]={activities:{digest:'reader'}};save();
 expect(prepare().profile.agent_selection).toMatchObject({agent:'general',activities:{digest:'reader'}});
});

test('错误的档案名和本单不存在的 Activity 会指明错误引用',()=>{
 const {prepare,catalog,save,workflow}=fixture();
 for(const [binding,reason] of [
  [{agent:'missing_main'},'missing_main'],
  [{activities:{digest:'missing_child'}},'missing_child'],
  [{activities:{typo:'reader'}},'unknown_activity_typo']
 ]){
  catalog.workflows[workflow]=binding;save();
  expect(()=>prepare()).toThrow(reason);
 }
});

test('目录不可读或无效时不会降级到旧配置',()=>{
 const {prepare,catalog,file,save}=fixture();
 fs.writeFileSync(file,'{');
 expect(()=>prepare()).toThrow('catalog_invalid');
 catalog.agents.general.env={};save();
 expect(()=>prepare()).toThrow('agent_invalid');
 delete catalog.agents.general.env;
 catalog.agents.general.model='bad"\nsandbox_mode="value';save();
 expect(()=>prepare()).toThrow('agent_invalid');
 fs.renameSync(file,file+'.other');
 fs.symlinkSync(file+'.other',file);
 expect(()=>prepare()).toThrow('catalog_unreadable');
});

test('已冻结的档案参与运行摘要，篡改内容无法恢复',()=>{
 const {prepare,save}=fixture();save();
 const manifest=prepare();
 manifest.profile.agent_selection.agents.general.model='changed';
 fs.writeFileSync(path.join(path.dirname(manifest.profile.cwd),'manifest.json'),JSON.stringify(manifest));
 expect(()=>prepare(manifest.run.run_id)).toThrow('immutable_conflict');
});

test('主 Agent 的复盘偏好随本机档案冻结，重放沿用原文',()=>{
 const {prepare,catalog,save}=fixture();
 catalog.review_instructions='优先复盘耗时。';save();
 const first=prepare();
 expect(first.profile.agent_selection.review_instructions).toBe(catalog.review_instructions);
 catalog.review_instructions='优先复盘重试。';save();
 expect(prepare(first.run.run_id)).toEqual(first);
 expect(prepare().profile.agent_selection.review_instructions).toBe(catalog.review_instructions);
 catalog.review_instructions={};save();
 expect(()=>prepare()).toThrow('foundation_agent_invalid');
});

test('身份仅从本机同名档案读取，缺失或错配不回退，重放不能换身份',()=>{
 const {config,prepare}=fixture();
 const subscription={resolved_auth_mode:'subscription'}, api={resolved_auth_mode:'api-only'};
 expect(prepare(undefined,{},api).profile.codex_auth).toEqual(config.codex_auth);
 expect(()=>prepare(undefined,{},subscription)).toThrow('foundation_worker_auth_profile_missing');
 config.codex_auth_profiles={subscription:config.codex_auth};
 expect(()=>prepare(undefined,{},subscription)).toThrow('foundation_worker_auth_profile_invalid');
 const home=path.join(config.bundle_root,'subscriber');
 fs.mkdirSync(home);
 config.codex_auth_profiles={subscription:{mode:'subscription',home}};
 const fresh=prepare(undefined,{},subscription);
 expect(fresh.profile.codex_auth).toEqual({mode:'subscription',home});
 expect(fresh.profile.commander.codexHome).toBe(home);
 expect(()=>prepare(fresh.run.run_id,{},api)).toThrow('immutable_conflict');
 expect(()=>prepare(undefined,{codex_auth_profiles:{}},subscription)).toThrow('input_authority_rejected');
 expect(()=>prepare(undefined,{},{resolved_auth_mode:'auto'})).toThrow();
});

registerRoutingCases(fixture);

test('接单遇到已冻结核验声明但未配置宿主，在 ready 和启动之前拒绝执行',async()=>{
 const file='activity-methods.json';
 const methods=JSON.stringify({verification:{key:'verification'}});
 const {claim,installed,config}=fixture({files:{'SKILL.md':hash('执行'),[file]:hash(methods)}});
 const job=claim(),{repo,revision}=job.runtime.profile_ref;
 fs.writeFileSync(path.join(installed,file),methods);
 job.release.payload.components.push({kind:'skill',repo,revision,path:file,digest:'sha256:'+hash(methods)});
 const calls=[];
 const result=await runFoundationWorkerOnce(config,{request:async(route,body)=>{
  calls.push(route);
  if(route==='/claim')return {job};
  expect(body.reason_code).toBe('foundation_worker_verification_configuration');
  return {task_id:job.task_id,run_id:job.run_id,status:'blocked'};
 }});
 expect(result.status).toBe('blocked');
 expect(calls).toEqual(['/claim','/tasks/'+job.task_id+'/preflight-failed']);
});
