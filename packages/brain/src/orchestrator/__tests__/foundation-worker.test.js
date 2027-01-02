import {digest} from '../commander-decision.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {afterEach,expect,test,vi} from 'vitest';
import {loadVerificationSource} from '../../../scripts/commander-workflow/verification-source.mjs';
import {prepareFoundationJob} from '../../../scripts/commander-workflow/foundation-worker-bundle.mjs';
import {loadCommanderManifest,agentsExecutionDeadline} from '../../../scripts/commander-workflow/host.mjs';
import {runFoundationWorkerOnce,readWorkerConfig,createFoundationRequest,inheritedAgentRootFd,supervisorEnvironment} from '../../../scripts/commander-workflow/foundation-worker.mjs';
import {parseFoundationProfile,preparedFoundationRun} from '../../workflow-foundation/contracts.js';
const roots=[];const hash=data=>createHash('sha256').update(data).digest('hex');
function fixture(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'foundation-worker-')));roots.push(root);
 const config={schema_version:1,brain_url:'http://127.0.0.1:5222',machine_id:'fixture-host',bundle_root:path.join(root,'bundles'),state_root:path.join(root,'states')};
 fs.mkdirSync(config.bundle_root,{mode:0o700});fs.mkdirSync(config.state_root,{mode:0o700});
 const repo='test/workflow',revision='a'.repeat(40),installed=path.join(config.bundle_root,repo,revision);fs.mkdirSync(installed,{recursive:true,mode:0o700});
 const sources={'adapter.mjs':'export function createRuntime(){throw Error("not executed in unit test")}', 'work.mjs':'process.exit(0)'};
 const files=Object.fromEntries(Object.entries(sources).map(([name,bytes])=>{fs.writeFileSync(path.join(installed,name),bytes);return [name,hash(bytes)];}));
 const contract={workflow:'sample',goal:'交出真实产物',activities:[{key:'work',order:1,budget:{max_duration_s:10,heartbeat_s:1},acceptance:{description:'读回产物'},failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:['unknown']}},runtime:{phase:'source',protocol:'json-stdio-v1',entry:'work.mjs',executor_kind:'code'}}]};
 const text=JSON.stringify({schema_version:1,contract,profile:{adapter:'adapter.mjs',files,commander:{provider:'adapter'}}});fs.writeFileSync(path.join(installed,'profile.json'),text);
 const workflowId=randomUUID(),versionId=randomUUID(),taskId=randomUUID(),runId=randomUUID();
 const runtime={kind:'commander-foundation-v1',profile_ref:{repo,path:'profile.json',revision,digest:'sha256:'+hash(text)},timeout_ms:30000,input_schema:{type:'object'}};
 const definition={workflow_id:workflowId,workflow_definition_version_id:versionId,snapshot_sha256:'b'.repeat(64)};
 const components=[{kind:'repo',repo,revision},...Object.entries({...sources,'profile.json':text}).map(([file,bytes])=>({kind:'code',repo,revision,path:file,digest:'sha256:'+hash(bytes)}))];
 const release={id:randomUUID(),target:config.machine_id+'/sample',payload:{components,workflows:[{id:versionId,workflow_id:workflowId,payload_sha256:definition.snapshot_sha256,payload:{contract:{key:'sample'},activities:[{slot_key:'work'}]}}]}};
 const job={task_id:taskId,run_id:runId,machine_id:config.machine_id,runtime,definition,release,input:{run_tag:runId,value:21},deadline_ms:Date.now()+30000};
 return {root,config,job,installed,text};
}
afterEach(()=>{vi.restoreAllMocks();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
test('短任务保留实际执行时间，清理预算不超出总截止时间',()=>{
 expect(agentsExecutionDeadline(11000,11000,1000)).toBeGreaterThan(1000);
 expect(agentsExecutionDeadline(11000,11000,1000)).toBeLessThan(11000);
 expect(agentsExecutionDeadline(31000,51000,1000)).toBe(31000);
});
test('API 密钥只传给选用 API 的宿主，不传给 Codex 或传统执行器',()=>{
 const env={OPENAI_AGENTS_API_KEY:'fixture-secret',CECELIA_INTERNAL_TOKEN:'fixture-internal',SAFE:'value'};
 for(const provider of ['codex','adapter'])expect(supervisorEnvironment(env,provider)).toEqual({SAFE:'value'});
 expect(supervisorEnvironment(env,'openai_agents')).toEqual({OPENAI_AGENTS_API_KEY:'fixture-secret',SAFE:'value'});
 expect(env.CECELIA_INTERNAL_TOKEN).toBe('fixture-internal');
});
test('同一 Worker 的 API 模式不继承订阅目录和 Codex 登录配置，研发执行保留原配置',()=>{
 const env={CODEX_HOME:'/fixture/only',OPENAI_AGENTS_API_KEY:'fixture-only'};
 expect(supervisorEnvironment(env,'openai_agents')).toEqual({OPENAI_AGENTS_API_KEY:'fixture-only'});
 expect(supervisorEnvironment(env,'codex')).toEqual({CODEX_HOME:'/fixture/only'});
});
test('发布方法原文进入Worker冻结清单，与服务端ready重建完全一致且恢复拒绝换方法',()=>{
 const f=fixture(),doc=JSON.parse(f.text),playbook={schema_version:1,content:'仅交付本流程的报告。\r\n按合同验收。'};
 function publish(value){doc.playbook=value;const text=JSON.stringify(doc);fs.writeFileSync(path.join(f.installed,'profile.json'),text);f.job.runtime.profile_ref.digest='sha256:'+hash(text);f.job.release.payload.components.find(c=>c.path==='profile.json').digest=f.job.runtime.profile_ref.digest;return text;}
 const text=publish(playbook),p=prepareFoundationJob(f.job,f.config);
 const serverDoc=parseFoundationProfile(text,f.job.runtime,f.job.release,f.job.release.payload.workflows[0]);
 const serverRun=preparedFoundationRun(f.job,serverDoc.contract,p.readyBody.runtime_revision,serverDoc.playbook);
 expect(serverRun).toEqual(p.manifest.run);expect(serverRun.playbook).toEqual(playbook);expect(p.readyBody.definition_sha256).toBe(serverRun.definition_sha256);
 expect(prepareFoundationJob(f.job,f.config).manifest).toEqual(p.manifest);
 publish({...playbook,content:'换了方法'});expect(()=>prepareFoundationJob(f.job,f.config)).toThrow('foundation_worker_immutable_conflict');
});
test('发布包复制到每run独立目录，身份与截止时间由Brain固定',()=>{
 const f=fixture(),p=prepareFoundationJob(f.job,f.config);
 expect(p.manifest.run.task_id).toBe(f.job.task_id);expect(p.manifest.run.run_id).toBe(f.job.run_id);expect(p.manifest.run.deadline_ms).toBe(f.job.deadline_ms);
 expect(p.manifest.profile.cwd).toBe(path.join(f.config.state_root,f.job.run_id,'bundle'));
 expect(fs.readFileSync(path.join(p.manifest.profile.cwd,'work.mjs'),'utf8')).toBe('process.exit(0)');
 expect(p.readyBody.profile_document).toBe(f.text);expect(p.readyBody.definition_sha256).toMatch(/^[a-f0-9]{64}$/);
 const nextId=randomUUID(),other=prepareFoundationJob({...f.job,run_id:nextId,input:{run_tag:nextId}},f.config);expect(other.manifest.profile.cwd).not.toBe(p.manifest.profile.cwd);
});
test('原生启动的运行版本绑定启动器和所有权，旧模式不受这些文件漂移影响',()=>{
 const f=fixture(),prepared=prepareFoundationJob(f.job,f.config);
 const native=structuredClone(prepared.manifest);
 native.profile.workflow_agent={workflow_skill:'workflow/SKILL.md'};
 const nativePath=path.join(f.root,'native.json');
 fs.writeFileSync(nativePath,JSON.stringify(native));
 const baseNative=loadCommanderManifest(nativePath);
 const baseLegacy=loadCommanderManifest(prepared.manifestPath);
 const read=fs.readFileSync.bind(fs);
 let changed;
 vi.spyOn(fs,'readFileSync').mockImplementation((file,...args)=>{
  const bytes=read(file,...args);
  return file instanceof URL && file.pathname.endsWith('/'+changed)?Buffer.concat([bytes,Buffer.from('\n// fixture drift')]):bytes;
 });
 for(const file of ['capability-cli.mjs','workflow-capabilities.mjs','codex-workflow-parent.mjs','activity-progress-mcp.mjs','workflow-app-server.mjs','agent-root-control.mjs','delegated-run-ownership.mjs']){
  changed=file;
  expect(()=>baseNative.verifySource()).toThrow('commander_runtime_source_drift');
  expect(loadCommanderManifest(nativePath).revision).not.toBe(baseNative.revision);
  expect(loadCommanderManifest(prepared.manifestPath).revision).toBe(baseLegacy.revision);
 }
});
test('Worker 可以加载指定 Agents API 的冻结运行清单',()=>{
 const f=fixture(),prepared=prepareFoundationJob(f.job,f.config);
 const manifest=structuredClone(prepared.manifest);
 manifest.profile.workflow_agent={workflow_skill:'workflow/SKILL.md'};
 manifest.profile.commander={provider:'openai_agents',model:'fixture-model'};
 const filename=path.join(f.root,'api-manifest.json');
 fs.writeFileSync(filename,JSON.stringify(manifest));
 expect(loadCommanderManifest(filename).profile.commander.provider).toBe('openai_agents');
});
test('Worker 接收注册工具隔离的 API Activity 清单，拒绝无隔离配置',()=>{
 const f=fixture(),doc=JSON.parse(f.text);
 doc.profile.commander={provider:'openai_agents',model:'fixture-model'};
 doc.profile.skill_runtime={activity_provider:'openai_agents',tool_isolation:'registered_only',host_tools:{entry:'work.mjs'}};
 const publish=()=>{const text=JSON.stringify(doc);fs.writeFileSync(path.join(f.installed,'profile.json'),text);f.job.runtime.profile_ref.digest='sha256:'+hash(text);f.job.release.payload.components.find(c=>c.path==='profile.json').digest=f.job.runtime.profile_ref.digest;};
 publish();const prepared=prepareFoundationJob(f.job,f.config);
 expect(prepared.agentWorkflow).toBeNull();
 expect(loadCommanderManifest(prepared.manifestPath).profile.skill_runtime.activity_provider).toBe('openai_agents');
 const g=fixture(),bad=JSON.parse(g.text);bad.profile.commander={provider:'openai_agents',model:'fixture-model'};bad.profile.skill_runtime={activity_provider:'openai_agents'};
 const text=JSON.stringify(bad);fs.writeFileSync(path.join(g.installed,'profile.json'),text);g.job.runtime.profile_ref.digest='sha256:'+hash(text);g.job.release.payload.components.find(c=>c.path==='profile.json').digest=g.job.runtime.profile_ref.digest;
 expect(()=>prepareFoundationJob(g.job,g.config)).toThrow();
});
test('Worker 从已发布的冻结配置准备 Agents API 工作流',()=>{
 const f=fixture(),document=JSON.parse(f.text),skill='workflow/SKILL.md',content='fixture workflow';
 fs.mkdirSync(path.join(f.installed,'workflow'));
 fs.writeFileSync(path.join(f.installed,skill),content);
 document.profile.commander={provider:'openai_agents',model:'fixture-model'};
 document.profile.workflow_agent={workflow_skill:skill};
 document.profile.files[skill]=hash(content);
 document.contract.activities[0].runtime.executor_kind='agent';
 const text=JSON.stringify(document);
 fs.writeFileSync(path.join(f.installed,'profile.json'),text);
 f.job.runtime.profile_ref.digest='sha256:'+hash(text);
 f.job.release.payload.components.find(c=>c.path==='profile.json').digest=f.job.runtime.profile_ref.digest;
 f.job.release.payload.components.push({kind:'skill',repo:f.job.runtime.profile_ref.repo,revision:f.job.runtime.profile_ref.revision,path:skill,digest:'sha256:'+hash(content)});
 const prepared=prepareFoundationJob(f.job,f.config);
 expect(prepared.manifest.profile.commander).toEqual({provider:'openai_agents',model:'fixture-model'});
 expect(prepared.agentWorkflow.workflowSkill.path).toBe(skill);
 // 按单选择认证方式时，冻结的 API 发布仍不得使用订阅档案或静默改换计费方式。
 expect(()=>prepareFoundationJob({...f.job,resolved_auth_mode:'subscription'},f.config)).toThrow('foundation_worker_api_subscription_unsupported');
 const api=prepareFoundationJob({...f.job,resolved_auth_mode:'api-only'},f.config);
 expect(api.readyBody.resolved_auth_mode).toBe('api-only');
 expect(api.manifest.profile).not.toHaveProperty('codex_auth');
 expect(prepared.manifest.profile).not.toHaveProperty('codex_auth');
 expect(prepared.manifest.profile).not.toHaveProperty('agent_selection');
 expect(prepareFoundationJob(f.job,f.config).manifest).toEqual(prepared.manifest);
 expect(()=>prepareFoundationJob({...f.job,input:{...f.job.input,agent_selection:{agent:'override'}}},f.config))
   .toThrow('foundation_worker_input_authority_rejected');
 expect(()=>prepareFoundationJob({...f.job,managed_binding:{device_id:'fixture-device'}},f.config)).toThrow('foundation_worker_api_managed_resource_unsupported');
});
test('恢复保持同manifest和业务产物；输入、deadline变化拒绝',()=>{
 const f=fixture(),first=prepareFoundationJob(f.job,f.config);fs.writeFileSync(path.join(first.manifest.profile.cwd,'output.json'),'original');
 expect(prepareFoundationJob(f.job,f.config).manifest).toEqual(first.manifest);expect(fs.readFileSync(path.join(first.manifest.profile.cwd,'output.json'),'utf8')).toBe('original');
 expect(()=>prepareFoundationJob({...f.job,input:{...f.job.input,value:22}},f.config)).toThrow(/immutable|conflict/);
 expect(()=>prepareFoundationJob({...f.job,deadline_ms:f.job.deadline_ms+1},f.config)).toThrow(/immutable|conflict/);
});
test('恢复不覆盖漂移代码，不补回缺失的冻结文件',()=>{
 const f=fixture(),p=prepareFoundationJob(f.job,f.config),work=path.join(p.manifest.profile.cwd,'work.mjs');fs.writeFileSync(work,'changed');
 expect(()=>prepareFoundationJob(f.job,f.config)).toThrow(/drift/);fs.unlinkSync(work);expect(()=>prepareFoundationJob(f.job,f.config)).toThrow(/missing/);
});
test('来源漂移、未发布组件、错误profile摘要均不生成manifest',()=>{
 for(const change of [f=>fs.writeFileSync(path.join(f.installed,'work.mjs'),'bad'),f=>f.job.release.payload.components.pop(),f=>f.job.runtime.profile_ref.digest='sha256:'+'c'.repeat(64)]){
  const f=fixture();change(f);expect(()=>prepareFoundationJob(f.job,f.config)).toThrow();expect(fs.existsSync(path.join(f.config.state_root,f.job.run_id,'manifest.json'))).toBe(false);
 }
});
test('拒绝路径逃逸、跨目录软链接和异机任务',()=>{
 const f=fixture();expect(()=>prepareFoundationJob({...f.job,machine_id:'other'},f.config)).toThrow(/machine/);f.job.runtime.profile_ref.path='../profile.json';expect(()=>prepareFoundationJob(f.job,f.config)).toThrow(/path/);
 const g=fixture();fs.unlinkSync(path.join(g.installed,'work.mjs'));fs.writeFileSync(path.join(g.root,'outside.mjs'),'process.exit(0)');fs.symlinkSync(path.join(g.root,'outside.mjs'),path.join(g.installed,'work.mjs'));expect(()=>prepareFoundationJob(g.job,g.config)).toThrow(/path|symlink/);
});
test('ready拒绝不执行；本地伪造成功文件不成为中央回执',async()=>{
 const f=fixture(),launch=vi.fn(),rejected=vi.fn(async route=>route==='/claim'?{job:f.job}:Promise.reject(Error('ready_rejected')));
 await expect(runFoundationWorkerOnce(f.config,{request:rejected,launch})).rejects.toThrow('ready_rejected');expect(launch).not.toHaveBeenCalled();
 const calls=[],request=async(route,body)=>{calls.push({route,body});if(route==='/claim')return {job:f.job};if(route.endsWith('/ready'))return {run:prepareFoundationJob(f.job,f.config).manifest.run};return {status:'blocked',task_id:f.job.task_id,run_id:f.job.run_id};};
 const result=await runFoundationWorkerOnce(f.config,{request,launch:async p=>{fs.writeFileSync(p.resultPath,'{"status":"completed"}');return {code:0};}});
 expect(result.status).toBe('blocked');expect(calls.at(-1).body).toEqual({machine_id:f.config.machine_id,run_id:f.job.run_id});
});
test('空队列不启动；启动异常仍请求server读回',async()=>{
 const f=fixture(),launch=vi.fn();expect(await runFoundationWorkerOnce(f.config,{request:async()=>({job:null}),launch})).toEqual({status:'idle'});expect(launch).not.toHaveBeenCalled();
 const request=vi.fn(async route=>route==='/claim'?{job:f.job}:route.endsWith('/ready')?{run:prepareFoundationJob(f.job,f.config).manifest.run}:{status:'in_progress',task_id:f.job.task_id,run_id:f.job.run_id});
 await expect(runFoundationWorkerOnce(f.config,{request,launch:async()=>{throw Error('spawn_failed');}})).rejects.toThrow('spawn_failed');expect(request.mock.calls.at(-1)[0]).toMatch(/reconcile$/);
});
test('配置拒绝远程明文URL、他人可写文件和任意command',()=>{
 const f=fixture(),file=path.join(f.root,'worker.json');fs.writeFileSync(file,JSON.stringify(f.config),{mode:0o600});expect(readWorkerConfig(file)).toMatchObject(f.config);
 fs.chmodSync(file,0o666);expect(()=>readWorkerConfig(file)).toThrow(/config/);fs.chmodSync(file,0o600);
 fs.writeFileSync(file,JSON.stringify({...f.config,brain_url:'http://example.com'}));expect(()=>readWorkerConfig(file)).toThrow(/url/);
 fs.writeFileSync(file,JSON.stringify({...f.config,command:'sh'}));expect(()=>readWorkerConfig(file)).toThrow(/config/);
 expect(inheritedAgentRootFd({})).toBeUndefined();
 for(const candidate of ['2','3junk','405586'])
  expect(()=>inheritedAgentRootFd({FOUNDATION_AGENT_ROOT_CONTROL_FD:candidate})).toThrow(/agent_root_control/);
});

test('源码预检失败回写明确原因且不启动；已ready任务由服务端保留blocked',async()=>{
 for(const status of ['failed','blocked']){
  const f=fixture();fs.writeFileSync(path.join(f.installed,'work.mjs'),'drift');const launch=vi.fn(),calls=[];
  const request=async(route,body)=>{calls.push({route,body});return route==='/claim'?{job:f.job}:{task_id:f.job.task_id,run_id:f.job.run_id,status};};
  expect((await runFoundationWorkerOnce(f.config,{request,launch})).status).toBe(status);expect(launch).not.toHaveBeenCalled();
  expect(calls.at(-1)).toEqual({route:`/tasks/${f.job.task_id}/preflight-failed`,body:{machine_id:f.config.machine_id,run_id:f.job.run_id,reason_code:'foundation_worker_source_drift'}});
 }
});

test('即使源码声明已冻结，profile也不能携带本机路径或凭据权限',()=>{
 for(const bad of [{cwd:'/tmp/untrusted'},{env:{CECELIA_INTERNAL_TOKEN:'forbidden'}},{skill_runtime:{codex:{command:'/bin/sh'}}}]){
  const f=fixture(),doc=JSON.parse(f.text);Object.assign(doc.profile,bad);const bytes=JSON.stringify(doc);
  fs.writeFileSync(path.join(f.installed,'profile.json'),bytes);f.job.runtime.profile_ref.digest='sha256:'+hash(bytes);
  f.job.release.payload.components.find(c=>c.path==='profile.json').digest=f.job.runtime.profile_ref.digest;
  expect(()=>prepareFoundationJob(f.job,f.config)).toThrow(/profile_authority|profile_command/);
 }
});

test('Commander调用时限随固定runtime进入run哈希，不能退回默认值',()=>{
 const f=fixture();f.job.runtime.commander_timeout_ms=2345;const p=prepareFoundationJob(f.job,f.config);
 expect(p.manifest.run.commander_timeout_ms).toBe(2345);
 expect(()=>prepareFoundationJob({...f.job,runtime:{...f.job.runtime,commander_timeout_ms:3456}},f.config)).toThrow(/immutable|conflict/);
});

 test('ready明确拒绝收账：过期未授权失败，已授权冲突只采纳服务端blocked',async()=>{
 for(const [code,status] of [['foundation_deadline_exceeded','failed'],['foundation_manifest_identity_conflict','blocked'],['foundation_profile_paths_invalid','failed'],['foundation_playbook_invalid','failed']]){
  const f=fixture(),launch=vi.fn(),calls=[];
  const request=createFoundationRequest(f.config,{env:{CECELIA_INTERNAL_TOKEN:'test-only'},fetchFn:async(url,options)=>{
   const route=url.pathname,body=JSON.parse(options.body);calls.push({route,body});
   if(route.endsWith('/claim'))return new Response(JSON.stringify({job:f.job}),{status:200});
   if(route.endsWith('/ready'))return new Response(JSON.stringify({error:code}),{status:code.endsWith('_invalid')?400:409});
   return new Response(JSON.stringify({task_id:f.job.task_id,run_id:f.job.run_id,status}),{status:200});
  }});
  expect((await runFoundationWorkerOnce(f.config,{request,launch})).status).toBe(status);expect(launch).not.toHaveBeenCalled();
  expect(calls.at(-1)).toEqual({route:`/api/brain/workflow-foundation/tasks/${f.job.task_id}/preflight-failed`,body:{machine_id:f.config.machine_id,run_id:f.job.run_id,reason_code:code}});
 }
});
 test('ready网络、5xx、鉴权与未知错误不声明预检失败',async()=>{
 for(const failure of [Error('network_unknown'),Object.assign(Error('foundation_deadline_exceeded'),{status:500}),Object.assign(Error('unauthorized'),{status:401}),Object.assign(Error('unexpected'),{status:409})]){
  const f=fixture(),launch=vi.fn(),calls=[];const request=async route=>{calls.push(route);if(route==='/claim')return {job:f.job};throw failure;};
  await expect(runFoundationWorkerOnce(f.config,{request,launch})).rejects.toThrow(failure.message);expect(launch).not.toHaveBeenCalled();expect(calls).toHaveLength(2);
 }
});

test('从正常领单入口启动单个 Workflow Skill，新模式无需 Activity 适配器', async () => {
  const f = fixture();
  f.config.codex_command = process.execPath;
  f.config.codex_auth = { mode: 'subscription', home: f.root };
  const doc = JSON.parse(f.text);
  delete doc.profile.adapter;
  delete doc.profile.files['adapter.mjs'];
  delete doc.profile.files['work.mjs'];
  const { repo, revision } = f.job.runtime.profile_ref;
  const workflowSkill = 'workflow/SKILL.md';
  const childSkill = 'activity/SKILL.md';
  doc.profile.workflow_agent = { workflow_skill: workflowSkill };
  doc.profile.commander = { provider: 'codex', model: 'fixture' };
  for (const relative of [workflowSkill, childSkill]) {
    const target = path.join(f.installed, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '# 冻结方法');
    const sha = hash(fs.readFileSync(target));
    doc.profile.files[relative] = sha;
    f.job.release.payload.components.push({ kind: 'skill', repo, revision, path: relative, digest: 'sha256:' + sha });
  }
  const text = JSON.stringify(doc);
  fs.writeFileSync(path.join(f.installed, 'profile.json'), text);
  f.job.runtime.profile_ref.digest = 'sha256:' + hash(text);
  f.job.release.payload.components.find(component => component.path === 'profile.json').digest = f.job.runtime.profile_ref.digest;
  const prepared=prepareFoundationJob(f.job,f.config);
  expect(prepared.manifest.profile.commander.codexBinSha256).toBe(hash(fs.readFileSync(fs.realpathSync(process.execPath))));
  expect(prepared.manifest.profile.workflow_agent.support_files).toEqual([childSkill]);
  expect(prepared.manifest.profile.adapter).toBeUndefined();
  let startAttempts=0;
  const request = vi.fn(async (route,body) => {
    if(route==='/claim')return {job:f.job};
    if(route.endsWith('/ready'))return {run:prepared.manifest.run};
    if(route.endsWith('/activity-progress')){
      if(body.action==='start'&&++startAttempts<=2)throw Object.assign(Error('transient_disconnect'),{status:503});
      return {task_id:f.job.task_id,run_id:f.job.run_id,id:body.id,action:body.action,replayed:false};
    }
    return {status:'blocked',task_id:f.job.task_id,run_id:f.job.run_id};
  });
  const launch = vi.fn(async (_prepared,{onActivityProgress}) => {
    for(const event of [{id:'unknown',action:'start'},{id:'work',action:'start',run_id:randomUUID()},
      {id:'work',action:'start'},{id:'work',action:'delivered',task_id:randomUUID()}])onActivityProgress(event);
  });
  const result = await runFoundationWorkerOnce(f.config,{request,launch,agentRootFd:45});
  expect(result.status).toBe('blocked');
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith(prepared,{onActivityProgress:expect.any(Function)});
  const start=`/tasks/${f.job.task_id}`;
  expect(request.mock.calls.map(([route])=>route)).toEqual(['/claim',start+'/ready',...Array(4).fill(start+'/activity-progress'),start+'/reconcile']);
  expect(request.mock.calls.filter(([route])=>route.endsWith('/activity-progress')).map(([,body])=>body)).toEqual(
    ['start','start','start','delivered'].map(action=>({machine_id:f.config.machine_id,run_id:f.job.run_id,id:'work',action})));
  const assignedTenant=randomUUID();
  f.job.tenant_id=assignedTenant;
  const privilegedLaunch=vi.fn();
  await runFoundationWorkerOnce(f.config,{request,launch:privilegedLaunch,agentRootFd:45});
  expect(privilegedLaunch).toHaveBeenCalledWith(prepared,{onActivityProgress:expect.any(Function),tenantId:assignedTenant,agentRootControl:{fd:45,scope:{
    task_id:f.job.task_id,run_id:f.job.run_id,tenant_id:assignedTenant,machine_id:f.config.machine_id,
  }}});
  expect(prepared.manifest.run.input).not.toHaveProperty('tenant_id');
});

test.each(['completed','failed','blocked','agent_exited'])('冷启动先核对中央回执 %s，不重新派发或依赖本地包',async state=>{
 const {job,config,installed}=fixture();
 job.run=prepareFoundationJob(job,config).manifest.run;
 job.execution_mode='native-parent';
 fs.rmSync(installed,{recursive:true,force:true});
 const launch=vi.fn(),calls=[];
 const receipt={task_id:job.task_id,run_id:job.run_id,...(state==='agent_exited'?{status:'in_progress',agent_exited:true}:{status:state})};
 const request=async(route,body)=>{
   calls.push(route);
   if(route==='/claim')return {job};
   expect(route).toBe('/tasks/'+job.task_id+'/reconcile');
   expect(body).toEqual({machine_id:config.machine_id,run_id:job.run_id});
   return receipt;
 };
 expect(await runFoundationWorkerOnce(config,{request,launch})).toEqual(receipt);
 expect(calls).toHaveLength(2);
 expect(launch).not.toHaveBeenCalled();
});

test('冷启动不消费其他运行的对账结果',async()=>{
 const {job,config}=fixture();
 job.run=prepareFoundationJob(job,config).manifest.run;
 job.execution_mode='native-parent';
 const launch=vi.fn(),request=async route=>route==='/claim'?{job}:{status:'completed',task_id:job.task_id,run_id:randomUUID()};
 await expect(runFoundationWorkerOnce(config,{request,launch})).rejects.toThrow('reconcile_identity_conflict');
 expect(launch).not.toHaveBeenCalled();
});

function verificationFixture(version='1.0.0',multiple=false){
 const f=fixture(),{job,config,installed}=f;
 const {repo,revision}=job.runtime.profile_ref;
 const roles=['order','delivery','readback','review'];
 const instance={key:'final',activity_key:'verification',after:'work',scope:['work'],
  input_mapping:Object.fromEntries(roles.map(role=>[role,'$input.final_'+role]))};
 const pointers=Object.fromEntries(roles.map(role=>['final_'+role,role==='review'?'':role+'-ref']));
 function publish(file,bytes){
  fs.writeFileSync(path.join(installed,file),bytes);
  job.release.payload.components.push({repo,revision,kind:'code',path:file,digest:'sha256:'+hash(bytes)});
  return hash(bytes);
 }
 const entry='check.mjs#runActivity';
 const profile=JSON.parse(f.text),instances=[instance];
 if(multiple){
  profile.contract.activities.push({...profile.contract.activities[0],key:'finish',order:2});
  job.release.payload.workflows[0].payload.activities.push({slot_key:'finish'});
  instances.unshift({...instance,key:'stage',input_mapping:Object.fromEntries(roles.map(role=>[role,'$input.stage_'+role]))});
  Object.assign(instance,{after:'finish',scope:['work','finish']});
 }
 const methods=JSON.stringify({workflow_key:'sample',verification:{key:'verification',entry,instances}});
 profile.profile.files['activity-methods.json']=publish('activity-methods.json',methods);
 const text=JSON.stringify(profile);
 fs.writeFileSync(path.join(installed,'profile.json'),text);
 job.runtime.profile_ref.digest='sha256:'+hash(text);
 job.release.payload.components.find(c=>c.path==='profile.json').digest=job.runtime.profile_ref.digest;
 const files={'check.mjs':publish('check.mjs',`
  import {stamp} from './stamp.mjs';
  export const verificationVersion='1.0.0';
  export async function runActivity(input,get){
   const original=await get('readback',input.readback);
   return {verdict:original.output,formal_release:false,missing:[],differences:[],evidence_sha256:stamp};
  }`),'stamp.mjs':publish('stamp.mjs',"export const stamp='a'.repeat(64)")};
 const contract={key:'verification',version,entry,files,skill_id:randomUUID(),revision:'f'.repeat(40)},contract_sha256=digest(contract);
 const id=randomUUID(),versionId=randomUUID();
 const registry={id,status:'active',activity_key:contract.key,current_definition_version_id:versionId,contract,contract_sha256,files,
  version:{id:versionId,activity_id:id,contract_sha256,payload:{activity_id:id,contract}}};
 const binding=structuredClone({activity_id:id,version_id:versionId,skill_id:contract.skill_id,version,
  revision:contract.revision,contract_sha256,entry,files});
 const source_origins=Object.fromEntries(Object.entries(files).map(([file,sha])=>[revision+':'+file,
  {repo:'test/shared',revision:contract.revision,path:file,digest:'sha256:'+sha}]));
 config.verification_host={registry,binding,source_origins,expectedObject:async()=>'item-21',resolvePointers:vi.fn(async()=>pointers),fetchOriginal:vi.fn((role,ref,context)=>({
  ref,id:context.task_id,run_id:context.run_id,phase:context.instance_key,output:'PASS',
  object_id:'item-21',workflow_key:'sample',scope:['work'],revision
 }))};
 return {...f,registry,prepare:()=>prepareFoundationJob(job,config)};
}

test('独立核验宿主装载冻结依赖，运行目录和原单输入均不能替换核验器',async()=>{
 const {prepare,job,config}=verificationFixture();
 const ready=prepare();
 expect(fs.existsSync(path.join(ready.manifest.profile.cwd,'check.mjs'))).toBe(false);
 fs.writeFileSync(path.join(ready.manifest.profile.cwd,'check.mjs'),'throw Error()');
 job.input.final_order='replacement';
 await expect(ready.verification.run('other')).rejects.toThrow('verification_sequence');
 await expect(ready.verification.run('final')).resolves.toMatchObject({verdict:'PASS',evidence_sha256:'a'.repeat(64)});
 expect(config.verification_host.fetchOriginal).toHaveBeenCalledWith('order','order-ref',
  {task_id:job.task_id,run_id:job.run_id,instance_key:'final'});
 await expect(ready.verification.run('final')).rejects.toThrow('verification_sequence');
});
test('核验拒绝未登记、错版、合同漂移和未冻结依赖',()=>{
 for(const change of [
  f=>{f.registry.status='draft';},
  f=>{f.registry.current_definition_version_id=randomUUID();},
  f=>{f.registry.version.payload.activity_id=randomUUID();},
  f=>{f.registry.version.contract_sha256='0'.repeat(64);},
  f=>{f.registry.contract.version='2.0.0';},
  f=>{f.job.release.payload.components.pop();},
  f=>{fs.appendFileSync(path.join(f.installed,'stamp.mjs'),' ');},
  f=>{f.job.input.final_delivery='client-input';},
  f=>{delete f.config.verification_host.resolvePointers;},
  f=>{delete f.config.verification_host.binding;}
 ]){
  const f=verificationFixture();change(f);
  expect(f.prepare).toThrow('foundation_worker_verification_');
 }
});
test('核验拒绝错版实现、原件缺失、串单、跨实例、非通过结论和运行区漂移',async()=>{
 await expect(verificationFixture('2.0.0').prepare().verification.run('final')).rejects.toThrow('verification_version');
 for(const patch of [null,{id:randomUUID()},{run_id:randomUUID()},{phase:'another'},{ref:'other'},{output:'UNKNOWN'}]){
  const {prepare,config}=verificationFixture(),host=config.verification_host,fetch=host.fetchOriginal;
  host.fetchOriginal=(...args)=>patch&&{...fetch(...args),...patch};
  await expect(prepare().verification.run('final')).rejects.toThrow('foundation_worker_verification_');
 }
 const ready=verificationFixture().prepare();
 fs.appendFileSync(path.join(ready.runDirectory,'verification','stamp.mjs'),' ');
 await expect(ready.verification.run('final')).rejects.toThrow('verification_drift');
});

test('受信绑定逐项拒绝错版注册及错误源，原单指针不能替代主 Agent 的核验上下文',async()=>{
 for(const field of ['activity_id','version_id','skill_id','version','revision','contract_sha256','entry','files']){
  const f=verificationFixture();
  f.config.verification_host.binding[field]=field==='files'?{}:'mismatch';
  expect(f.prepare).toThrow('verification_binding');
 }
 const f=verificationFixture();
 f.config.verification_host.resolvePointers=async()=>({});
 await expect(f.prepare().verification.run('final')).rejects.toThrow('verification_pointer');
 expect(f.config.verification_host.fetchOriginal).not.toHaveBeenCalled();
 const old=verificationFixture();
 old.job.input.verification_host={registry:old.registry};
 delete old.config.verification_host;
 expect(old.prepare().verification).toBeUndefined();
});

test('三份原件一致仍须符合本次指定对象、冻结流程和范围，业务输出不得冲突',async()=>{
 for(const patch of [{object_id:'other'},{workflow_key:'other'},{scope:['other']},{revision:'b'.repeat(40)},
  {output:{scope:['other']}},{output:{revision:'b'.repeat(40)}},{expected:{scope:[]}}]){
  const f=verificationFixture(),host=f.config.verification_host,fetch=host.fetchOriginal;
  host.fetchOriginal=(...args)=>({...fetch(...args),...patch});
  await expect(f.prepare().verification.run('final')).rejects.toThrow(patch.output||patch.expected?'verification_output':'verification_envelope');
 }
 const f=verificationFixture();
 f.config.verification_host.expectedObject=()=>undefined;
 await expect(f.prepare().verification.run('final')).rejects.toThrow('verification_object');
});
test('中央源提交、路径和摘要应逐文件与冻结登记对应',()=>{
 for(const patch of [{revision:'b'.repeat(40)},{digest:'sha256:'+'c'.repeat(64)},{path:'other.mjs'}]){
  const f=verificationFixture(),origins=f.config.verification_host.source_origins;
  Object.assign(Object.values(origins)[1],patch);
  expect(f.prepare).toThrow('verification_source');
 }
});

test.each(['missing','duplicate','conflict','wrong-kind'])('独立核验包拒绝清单异常 %s',async fault=>{
 const f=verificationFixture(),{job,config}=f;
 const {registry,binding,source_origins}=config.verification_host;
 const components=structuredClone(job.release.payload.components);
 const entry=components.find(c=>c.path==='check.mjs');
 job.release.payload.components=components.filter(c=>!Object.hasOwn(registry.files,c.path));
 if(fault==='missing')components.splice(components.indexOf(entry),1);
 if(fault==='duplicate')components.push(entry);
 if(fault==='conflict')job.release.payload.components.push({...entry,digest:'sha256:'+'0'.repeat(64)});
 if(fault==='wrong-kind')entry.kind='skill';
 const bundle=JSON.stringify({source_origins,components});
 fs.writeFileSync(path.join(config.bundle_root,'bundle.json'),bundle);
 config.verification_source={mode:'managed',binding,bundle_sha256:hash(bundle),workflow_keys:['sample']};
 job.tenant_id='team';
 vi.stubEnv('CECELIA_INTERNAL_TOKEN','fixture');
 vi.stubGlobal('fetch',async()=>Response.json({registry,binding}));
 try{
  config.verification_host=await loadVerificationSource(config,job);
  expect(f.prepare).toThrow(/verification_component/);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
});

test('受管核验只接受控制通道原件，跨阶段和恢复时按真实指针防重',async()=>{
 const f=verificationFixture(undefined,true),{job,config}=f;
 const {registry,binding,source_origins}=config.verification_host;
 const components=job.release.payload.components;
 const bundle=JSON.stringify({source_origins,components});
 job.release.payload.components=components.filter(c=>!Object.hasOwn(registry.files,c.path));
 fs.writeFileSync(path.join(config.bundle_root,'bundle.json'),bundle);
 config.verification_source={mode:'managed',binding,bundle_sha256:hash(bundle),workflow_keys:['sample']};
 job.tenant_id='team';
 vi.stubEnv('CECELIA_INTERNAL_TOKEN','fixture');
 vi.stubGlobal('fetch',async()=>Response.json({registry,binding}));
 try{
  delete config.verification_host;
  const request=vi.fn(async(route,body)=>{
   if(route==='/claim')return {job};
   expect(route).toContain('preflight-failed');
   expect(body.reason_code).toBe('foundation_worker_verification_control_required');
   return {task_id:job.task_id,run_id:job.run_id,status:'blocked'};
  });
  expect((await runFoundationWorkerOnce(config,{request})).status).toBe('blocked');
  config.verification_host=await loadVerificationSource(config,job);
 }finally{vi.unstubAllGlobals();vi.unstubAllEnvs();}
 const {verification,manifest}=f.prepare();
 expect(verification.mode).toBe('managed');
 expect(manifest.profile.verification_plan.mode).toBe('managed');
 expect(manifest.profile.verification_plan).not.toHaveProperty('read_keys');
 const packet=(phase,readback)=>{
  const identity={id:job.task_id,run_id:job.run_id,tenant_id:job.tenant_id,phase,workflow_key:'sample',
   revision:job.runtime.profile_ref.revision,object_id:'item-21',scope:phase==='stage'?['work']:['work','finish']};
  const refs={order:phase+'/order',delivery:phase+'/delivery',readback,review:''};
  return {object:{...identity,refs},...Object.fromEntries(['order','delivery','readback'].map(role=>
   [role,{...identity,role,ref:refs[role],output:'PASS'}]))};
 };
 const stage=packet('stage','r1'),final=packet('final','r2');
 const run=verification.run;
 await expect(run('stage',stage.object.refs,[],stage)).rejects.toThrow(/mode/);
 await expect(run('stage')).rejects.toThrow(/mode/);
 await expect(run('stage',undefined,[],stage)).resolves.toMatchObject({verdict:'PASS'});
 const prior=[Object.values(stage.object.refs).filter(Boolean).map(v=>digest(v))];
 for(const verify of [run,f.prepare().verification.run]){
  await expect(verify('final',undefined,prior,packet('final','r1'))).rejects.toThrow(/pointer/);
  await expect(verify('final',undefined,prior,final)).resolves.toMatchObject({verdict:'PASS'});
 }
 await expect(verificationFixture().prepare().verification.run('final',undefined,[],final)).rejects.toThrow(/mode/);
});

test('受管读回仅公开已登记实例名，恢复前允许当前实例读取，核验完成或并发时拒绝',async()=>{
 const {job,config,prepare}=verificationFixture(undefined,true);
 const {registry,binding,source_origins,expectedObject,resolvePointers,fetchOriginal}=config.verification_host;
 const host=config.verification_host={registry,binding,source_origins,mode:'managed',sharedComponents:job.release.payload.components,fromPacket:()=>({
  expectedObject,resolvePointers,fetchOriginal:(...args)=>({...fetchOriginal(...args),scope:['work','finish']})
 })};
 const reader=vi.fn(async()=>[{value:'private-row'}]);
 host.readers={unknown:reader};
 expect(prepare).toThrow(/verification_reader/);
 host.readers={final:reader};
 const {manifest,verification}=prepare();
 expect(manifest.profile.verification_plan).toEqual({mode:'managed',binding_sha256:digest(binding),
  instances:verification.instances,read_keys:['final']});
 expect(verification.read_keys).toEqual(['final']);
 await expect(verification.read('stage')).rejects.toThrow(/verification_reader/);
 await expect(verification.read('constructor')).rejects.toThrow(/verification_reader/);
 reader.mockResolvedValueOnce([]);
 await expect(verification.read('final')).rejects.toThrow(/verification_reader/);
 const first=verification.read('final');
 const concurrent=verification.read('final');
 await expect(first).resolves.toEqual([{value:'private-row'}]);
 await expect(concurrent).rejects.toThrow(/verification_sequence/);
 const prior=[['old1','old2','old3'].map(v=>digest(v))];
 await expect(verification.run('final',undefined,prior,{})).resolves.toMatchObject({verdict:'PASS'});
 await expect(verification.read('final')).rejects.toThrow(/verification_sequence/);
 expect(reader.mock.calls).toEqual([[],[]]);
});
