import {it,expect} from 'vitest';
import {validateDefinition,validateReferences} from '../workflow-authoring/registration.js';
import {authoringMutationError} from '../workflow-authoring/task-guard.js';
import {dispatchNotionFoundation,notionFoundationSelection} from '../notion-foundation-dispatch.js';
import {ENGLISH_TASKS_DB} from '../notion-leadgen-dispatch.js';
const id='11111111-1111-4111-8111-111111111111';
it('Notion 选择的已发布 Workflow 使用冻结的 API Skill 配置领单',async()=>{
 const f=delegatedProfileFixture();
 f.doc.profile.commander={provider:'openai_agents',model:'fixture-model'};
 let selectedProfile;
 const marker=notionFoundationSelection('请执行 [workflow:api-report]');
 const bindingJson=JSON.stringify({'api-report':{workflow_id:id,release_id:id,source_tenant_id:'team',tenant_id:'tenant'}});
 let dispatched;
 const result=await dispatchNotionFoundation({}, {key:marker.key,pageId:id,title:'报告',sourceDatabaseId:ENGLISH_TASKS_DB,
  sourceTenantId:'team',bindingJson,body:'{"subject":"核验"}'},
 {createTask:async(_db,job,origin)=>{dispatched={job,origin};if(job.release_id===id)selectedProfile=f.parse().profile;return {task:{id}};}});
 expect(result).toEqual({taskId:id,kind:'workflow_dispatch'});
 expect(dispatched.job).toMatchObject({workflow_id:id,release_id:id,idempotency_key:id,input:{subject:'核验'}});
 expect(dispatched.origin.notionFoundation).toMatchObject({pageId:id,workflowKey:'api-report'});
 expect(selectedProfile.commander).toEqual({provider:'openai_agents',model:'fixture-model'});
 expect(selectedProfile.workflow_agent.workflow_skill).toBe('skills/report/SKILL.md');
});
export const runtime=()=>({kind:'commander-foundation-v1',profile_ref:{repo:'example/workflows',path:'workflows/report/profile.json',revision:'a'.repeat(40),digest:'sha256:'+'b'.repeat(64)},timeout_ms:60000,input_schema:{type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false}});
const definition=()=>({key:'example_report',name:'报告',capability_id:id,channel:'internal',form:'pipeline',version:'1.0.0',source:{ref:'workflows/report/definition.json',revision:'a'.repeat(40)},runtime:runtime(),activities:[{key:'report',name:'生成报告',executor_kind:'code',acceptance:['真实报告与输入一致'],implementation:{kind:'code',ref:'workflows/report/run.mjs',version:'1.0.0'}}]});
it('新底座定义不强制伪造OpenClaw skill_id，仍通过真实登记校验',async()=>{
 expect(validateDefinition(definition())).toBe(true);
 const queries=[];const db={query:async(sql)=>{queries.push(sql);if(sql.includes('FROM capabilities'))return {rows:[{id,parent_journey_id:id,status:'active'}]};if(sql.includes('FROM skill_registry'))return {rows:[]};throw Error(sql);}};
 expect(await validateReferences(db,definition(),{requireActive:true})).toBe(true);
});
it('普通任务PATCH不可把foundation任务写为成功或改运行绑定',()=>{
 expect(authoringMutationError({payload:{commander_protocol:'commander-foundation-v1'}},{status:'completed'})).toMatchObject({code:'FOUNDATION_CONTROL_OWNED'});
 expect(authoringMutationError({}, {result:{foundation_runner:{status:'completed'}}})).toMatchObject({code:'FOUNDATION_CONTROL_RESERVED'});
 for(const key of ['standalone_outreach_order','standalone_outreach_approval']){
  expect(authoringMutationError({}, {result:{[key]:{}}})).toMatchObject({code:'STANDALONE_OUTREACH_AUTHORITY_RESERVED'});
 }
});

import {validateFoundationRuntime,validateFoundationInput,byteHash,parseFoundationProfile,preparedFoundationRun} from './contracts.js';
import {verifyFoundationObservation} from './reconcile.js';
import {digest} from '../orchestrator/commander-decision.js';

it('主 Codex 的退出回执只表明进程结束，不给业务任务结单',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 observed.input.push('native-parent');
 expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_result_unverified');
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'}};
 expect(verifyFoundationObservation(job,observed)).toEqual({status:'agent_exited',result:observed.output});
 expect(()=>verifyFoundationObservation({...job,execution_mode:undefined},observed)).toThrow('foundation_dbos_identity_conflict');
});
it('原生交件绑定同一次运行，无独立验收则保留待核',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 observed.input.push('native-parent');
 const receipt={task_id:job.task_id,run_id:job.run_id,status:'completed',summary:'已核对产物',evidence:[{ref:'record:42'}]};
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result:receipt};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'blocked',reason:'foundation_workflow_verification_required',workflow_status:'SUCCESS',result:observed.output});
 for(const bad of [{run_id:id},{evidence:[]},{unknown:'unexpected'}]){
  observed.output.workflow_result={...receipt,...bad};
  expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_workflow_receipt_invalid');
 }
});
it('原生结果须由该运行登记的验收器核过原交件才能完成',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 job.result_verifier_sha256='c'.repeat(64);
 observed.input.push('native-parent');
 const workflow_result={task_id:job.task_id,run_id:job.run_id,status:'completed',summary:'现场交件',evidence:[{ref:'record:42'}]};
 const evidence=[{ref:'store:readback:42'}];
 const workflow_verification={verifier_sha256:job.result_verifier_sha256,definition_sha256:job.run.definition_sha256,
  result_sha256:digest(workflow_result),evidence};
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result,workflow_verification};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'completed',workflow_status:'SUCCESS'});
 expect(verifyFoundationObservation({...job,result_verifier_sha256:undefined},observed)).toMatchObject({status:'blocked'});
 for(const changes of [{verifier_sha256:'d'.repeat(64)},{definition_sha256:'d'.repeat(64)},{result_sha256:'d'.repeat(64)},{evidence:[]}]){
  observed.output.workflow_verification={...workflow_verification,...changes};
  expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'blocked'});
 }
});

it('纯 Skill 可凭本次冻结运行的完整 Activity 交件结单',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 job.completion_mode='skill-deliveries-v1';
 job.profile_sha256=job.runtime.profile_ref.digest;
 const report=activity();
 report.runtime.executor_kind='agent';
 const second={...report,key:'second',order:2};
 job.run=preparedFoundationRun(job,{workflow:'example_report',activities:[report,second]},'e'.repeat(64));
 observed.input=[job.run,'native-parent'];
 const workflow_result={task_id:job.task_id,run_id:job.run_id,status:'completed',summary:'已按 Skill 核对交付',
  evidence:[{ref:'report:42'}],deliveries:[
   {activity_key:'report',outputs:{report:'report:42'}},
   {activity_key:'second',outputs:{readback:'report:42'}},
  ]};
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'completed',workflow_status:'SUCCESS'});
 expect(verifyFoundationObservation({...job,completion_mode:undefined},observed)).toMatchObject({status:'blocked'});
 expect(verifyFoundationObservation({...job,result_verifier_sha256:'c'.repeat(64)},observed)).toMatchObject({status:'blocked'});
 observed.output.workflow_result={...workflow_result,deliveries:workflow_result.deliveries.slice(0,1)};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'blocked'});
 observed.output.workflow_result={...workflow_result,run_id:id};
 expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_workflow_receipt_invalid');
});

it('保留冻结 Activity 的业务交件，拒绝未知或重复 Activity',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 observed.input.push('native-parent');
 const delivery={activity_key:'report',outputs:{Report:[{id:'record:42'}]}};
 const workflow_result={task_id:job.task_id,run_id:job.run_id,status:'completed',summary:'已核对原报告',
  evidence:[{ref:'record:42'}],deliveries:[delivery]};
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'blocked',result:{workflow_result}});
 let deep={end:true};
 for(let i=0;i<45;i++)deep={nested:deep};
 for(const deliveries of [[{...delivery,activity_key:'unknown'}],[delivery,delivery],[{...delivery,outputs:[]}],[{...delivery,outputs:deep}]]) {
  observed.output.workflow_result={...workflow_result,deliveries};
  expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_workflow_receipt_invalid');
 }
});
import {buildTerminalUpdate} from '../lib/task-terminal.js';
const activity=()=>({key:'report',order:1,budget:{max_duration_s:10,heartbeat_s:1},acceptance:{description:'结果为42'},failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:['unknown']}},runtime:{phase:'source',protocol:'json-stdio-v1',entry:'work.mjs',argv:[],executor_kind:'code'}});
function profileFixture(playbook){
 const doc={schema_version:1,contract:{workflow:'example_report',activities:[activity()]},profile:{adapter:'adapter.mjs',files:{'adapter.mjs':'c'.repeat(64),'work.mjs':'d'.repeat(64)}}};
 if(playbook!==undefined)doc.playbook=playbook;
 const text=JSON.stringify(doc),r=runtime();r.profile_ref.digest='sha256:'+byteHash(text);
 return {doc,text,r,release:{payload:{components:[{kind:'code',...r.profile_ref},...Object.entries(doc.profile.files).map(([path,hash])=>({kind:'code',...r.profile_ref,path,digest:'sha256:'+hash}))]}},workflow:{payload:{contract:{key:'example_report'},activities:[{slot_key:'report'}]}}};
}
it('拒绝浮动版本、目录穿越、非法预算和异步远程schema',()=>{
 for(const change of [r=>r.profile_ref.revision='main',r=>r.profile_ref.path='../profile.json',r=>r.timeout_ms=Infinity,r=>r.input_schema.$async=true,r=>r.input_schema.$ref='https://example.invalid/schema']){const r=runtime();change(r);expect(()=>validateFoundationRuntime(r)).toThrow();}
});
it('输入遵从冻结schema且不能覆盖原run身份',()=>{
 expect(validateFoundationInput(runtime(),{value:42})).toEqual({value:42});
 for(const input of [{value:'42'},{value:42,extra:1},{value:42,run_tag:id},{}])expect(()=>validateFoundationInput(runtime(),input)).toThrow();
});
it('profile精确字节及每份依赖必须进入release组件',()=>{
 const f=profileFixture();expect(parseFoundationProfile(f.text,f.r,f.release,f.workflow).contract.activities).toHaveLength(1);
 expect(()=>parseFoundationProfile(f.text+' ',f.r,f.release,f.workflow)).toThrow('foundation_profile_digest_mismatch');
 f.release.payload.components.pop();expect(()=>parseFoundationProfile(f.text,f.r,f.release,f.workflow)).toThrow('foundation_dependency_unbound');
});
it('固定profile不能注入宿主路径或缩减冻结活动集合',()=>{
 const f=profileFixture();f.doc.profile.cwd='/tmp';f.text=JSON.stringify(f.doc);f.r.profile_ref.digest='sha256:'+byteHash(f.text);
 expect(()=>parseFoundationProfile(f.text,f.r,f.release,f.workflow)).toThrow('foundation_profile_invalid');
 const g=profileFixture();g.workflow.payload.activities.push({slot_key:'missing'});expect(()=>parseFoundationProfile(g.text,g.r,g.release,g.workflow)).toThrow('foundation_activity_binding_mismatch');
});
function observationFixture(){
 const f=profileFixture();const job={task_id:id,run_id:'22222222-2222-4222-8222-222222222222',runtime:f.r,input:{value:42,run_tag:'22222222-2222-4222-8222-222222222222'},deadline_ms:Date.now()+60000};job.run=preparedFoundationRun(job,f.doc.contract,'e'.repeat(64));
 return {job,observed:{workflowID:`commander-foundation:${job.run_id}`,applicationVersion:job.run.runtime_revision,status:'SUCCESS',input:[job.run],output:{task_id:id,run_id:job.run_id,status:'completed',business_pass:true,receipts:[{scope:'activity',activity_key:'report',activities:[{key:'report',validator_verdict:{verdict:'pass'},attempts:[{status:'completed',external_effect:'none',execution_stopped:true}]}]}]}}};
}
it('仅接受DBOS原run原runtime及独立checker通过的成功结果',()=>{
 const {job,observed}=observationFixture();expect(verifyFoundationObservation(job,observed).status).toBe('completed');
 expect(()=>verifyFoundationObservation(job,{...observed,applicationVersion:'f'.repeat(64)})).toThrow('foundation_dbos_identity_conflict');
 const bad=structuredClone(observed);bad.output.receipts[0].activities[0].validator_verdict.verdict='fail';expect(()=>verifyFoundationObservation(job,bad)).toThrow('foundation_result_unverified');
 expect(verifyFoundationObservation(job,{...observed,status:'PENDING'})).toBeNull();
});
it('DBOS真实恢复耗尽终态进入blocked，不永久挂in_progress',()=>{
 const {job,observed}=observationFixture();expect(verifyFoundationObservation(job,{...observed,status:'MAX_RECOVERY_ATTEMPTS_EXCEEDED'})).toMatchObject({status:'blocked',reason:'foundation_dbos_execution_unknown'});
});
it('普通终态出口不得绕过foundation，专用出口同时核验task_run与DBOS绑定',()=>{
 expect(buildTerminalUpdate(id,'completed').sql).toContain("IS DISTINCT FROM 'commander-foundation-v1'");
 const proof={runId:id,status:'completed',definitionSha256:'e'.repeat(64)};
 const sql=buildTerminalUpdate(id,'completed',{foundationReconciliation:proof}).sql;
 expect(sql).toContain("fr.context->>'source'='commander-foundation'");expect(sql).toContain("{foundation_reconciliation,dbos_status}'='SUCCESS'");
 expect(()=>buildTerminalUpdate(id,'completed',{foundationReconciliation:{...proof,mode:'preflight'}})).toThrow('foundation_terminal_proof_invalid');
});
it('DBOS成功也不能缺活动、重复receipt或带未知副作用',()=>{
 const {job,observed}=observationFixture();
 const extra=structuredClone(activity());extra.key='second';extra.order=2;job.run=preparedFoundationRun(job,{workflow:'example_report',activities:[activity(),extra]},'e'.repeat(64));observed.input=[job.run];
 expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_result_unverified');
 observed.output.receipts.push(structuredClone(observed.output.receipts[0]));expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_result_unverified');
 const f=observationFixture();f.observed.output.receipts[0].activities[0].attempts=[{status:'completed',external_effect:'unknown'}];expect(()=>verifyFoundationObservation(f.job,f.observed)).toThrow('foundation_result_unverified');
});
it('冻结合同显式stop可省略后续source，但必须完成finalize',()=>{
 const {job,observed}=observationFixture();const first=activity();first.runtime.on_status={done:'stop',needs_review:'pause'};
 const skipped={...activity(),key:'skipped',order:2},cleanup={...activity(),key:'cleanup',order:3,runtime:{...activity().runtime,phase:'finalize'}};
 job.cleanup_deadline_ms=job.deadline_ms+10000;job.run=preparedFoundationRun(job,{workflow:'example_report',activities:[first,skipped,cleanup]},'e'.repeat(64));observed.input=[job.run];
 expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_result_unverified');
 const receipt=structuredClone(observed.output.receipts[0]);receipt.activity_key='cleanup';receipt.activities[0].key='cleanup';observed.output.receipts.push(receipt);observed.output.cleanup_status='completed';
 expect(verifyFoundationObservation(job,observed).status).toBe('completed');
});

it.each([null,{},'方法',{schema_version:2,content:'方法'},{schema_version:1,content:' '},{schema_version:1,content:'文'.repeat(22000)},{schema_version:1,content:'方法',contract:{}}])('已发布但格式非法的Playbook在ready拒绝：%j',playbook=>{
 const f=profileFixture(playbook);
 expect(()=>parseFoundationProfile(f.text,f.r,f.release,f.workflow)).toThrow(expect.objectContaining({code:'foundation_playbook_invalid',status:400}));
});
it('Playbook正文是发布原文，不按路径解释或混入契约',()=>{
 const playbook={schema_version:1,content:'/业务知识/说明：只核对本流程\r\n'};const f=profileFixture(playbook);
 const parsed=parseFoundationProfile(f.text,f.r,f.release,f.workflow);expect(parsed.playbook).toEqual(playbook);expect(parsed.contract.playbook).toBeUndefined();
 expect(parseFoundationProfile(profileFixture().text,profileFixture().r,profileFixture().release,profileFixture().workflow).playbook).toBeUndefined();
});

function delegatedProfileFixture() {
  const f = profileFixture();
  const { profile } = f.doc;
  profile.commander = { provider: 'codex' };
  profile.workflow_agent = { workflow_skill: 'skills/report/SKILL.md', support_files: ['skills/report/references/methods.json'] };
  delete profile.adapter;
  delete profile.files['adapter.mjs'];
  for (const path of [profile.workflow_agent.workflow_skill, ...profile.workflow_agent.support_files, 'skills/create-report/SKILL.md']) {
    const digest = byteHash(path);
    profile.files[path] = digest;
    f.release.payload.components.push({ kind: 'skill', ...f.r.profile_ref, path, digest: 'sha256:' + digest });
  }
  const parse = () => {
    const text = JSON.stringify(f.doc);
    f.r.profile_ref.digest = 'sha256:' + byteHash(text);
    f.release.payload.components[0].digest = f.r.profile_ref.digest;
    return parseFoundationProfile(text, f.r, f.release, f.workflow);
  };
  return { ...f, parse, deployment: () => [JSON.stringify(f.doc), f.r, f.release, f.workflow] };
}

it('主 Agent 绑定只需要冻结的 Workflow Skill 和资源文件', () => {
  const f = delegatedProfileFixture();
  expect(f.parse().profile.workflow_agent).toEqual(f.doc.profile.workflow_agent);
  f.doc.profile.workflow_agent.workflow_skill = 'skills/unpublished/SKILL.md';
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it('API 执行要求固定模型并拒绝宿主资源提供方', () => {
  const f=delegatedProfileFixture();
  f.doc.profile.commander={provider:'openai_agents'};
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
  f.doc.profile.commander.model='fixture-model';
  f.doc.profile.workflow_agent.resource_provider='work.mjs';
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it('Workflow 底座允许通过发布配置选择 Agents API，并继续核验冻结的 Skill', () => {
  const f = delegatedProfileFixture();
  f.doc.profile.commander = { provider: 'openai_agents', model: 'fixture-model' };
  expect(f.parse().profile.commander.provider).toBe('openai_agents');
  f.doc.profile.workflow_agent.workflow_skill = 'skills/unpublished/SKILL.md';
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it('Workflow 可声明已发布的通用资源提供方，拒绝把 Skill 或未发布入口当成提供方', () => {
  const f=delegatedProfileFixture(), entry='work.mjs';
  f.doc.profile.workflow_agent.resource_provider=entry;
  expect(f.parse().profile.workflow_agent.resource_provider).toBe(entry);
  const component=f.release.payload.components.find(item=>item.path===entry);
  component.kind='skill';
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
  component.kind='code';
  f.doc.profile.workflow_agent.resource_provider='unpublished.mjs';
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
  f.doc.profile.workflow_agent.resource_provider=f.doc.profile.workflow_agent.workflow_skill;
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it('原生 Workflow 独立验收器只接受同发布内冻结的代码组件',()=>{
 const f=delegatedProfileFixture(),entry='work.mjs';
 f.doc.profile.workflow_agent.result_verifier=entry;
 expect(f.parse().profile.workflow_agent.result_verifier).toBe(entry);
 const component=f.release.payload.components.find(item=>item.path===entry);
 component.kind='skill';
 expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it.each([
  f => { f.doc.profile.workflow_agent.support_files = [f.doc.profile.workflow_agent.workflow_skill]; },
  f => { f.doc.profile.workflow_agent.support_files = ['adapter.mjs']; },
  f => { f.doc.profile.commander.provider = 'adapter'; },
  f => { f.doc.playbook = { schema_version: 1, content: '另一个预制调度方法' }; },
  f => { f.release.payload.components.find(entry => entry.path === f.doc.profile.workflow_agent.workflow_skill).kind = 'code'; },
])('主 Agent 模式拒绝重复文件、混用 Playbook 或错误的 Skill 类型', change => {
  const f = delegatedProfileFixture();
  change(f);
  expect(f.parse).toThrow('foundation_workflow_agent_binding_invalid');
});

it('原生未交件的失败和待复核保留原状态及说明，完成仍拒绝显式空交件',()=>{
 const {job,observed}=observationFixture();
 job.execution_mode='native-parent';
 observed.input.push('native-parent');
 const result={task_id:job.task_id,run_id:job.run_id,status:'needs_review',summary:'原始检查不足',evidence:[],deliveries:[]};
 observed.output={task_id:job.task_id,run_id:job.run_id,status:'agent_exited',
  agent_process:{exit_code:0,transcript_path:'/fixture/native.jsonl'},workflow_result:result};
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'blocked',reason:result.summary,result:{workflow_result:result}});
 const failed={...result,status:'failed'};
 observed.output.workflow_result=failed;
 expect(verifyFoundationObservation(job,observed)).toMatchObject({status:'failed',result:{workflow_result:failed}});
 observed.output.workflow_result={...result,status:'completed',evidence:[{ref:'evidence:1'}]};
 expect(()=>verifyFoundationObservation(job,observed)).toThrow('foundation_workflow_receipt_invalid');
});

function apiPairFixture(){
 const f=delegatedProfileFixture(),p=f.doc.profile;
 const workflow_skill=p.workflow_agent.workflow_skill;
 delete p.workflow_agent;
 p.commander={provider:'openai_agents',model:'fixture'};
 f.doc.contract.activities[0].runtime.executor_kind='agent';
 p.skill_runtime={workflow_skill,tools:'work.mjs',activity_provider:'openai_agents',tool_isolation:'registered_only',
  host_tools:{command:'@node',entry:'work.mjs'},activities:{report:{skill:'skills/create-report/SKILL.md',checker:{command:'@node',entry:'work.mjs'}}}};
 return f;
}
it('同一发布内绑定两个 API Skill，拒绝混用订阅、重复角色和未发布子 Skill',()=>{
 const f=apiPairFixture();
 expect(f.parse().profile.commander.provider).toBe('openai_agents');
 for(const change of [
  p=>p.commander.provider='codex',
  p=>p.skill_runtime.activity_provider='codex',
  p=>p.skill_runtime.activities.report.skill=p.skill_runtime.workflow_skill,
  p=>p.skill_runtime.activities.report.skill='missing/SKILL.md',
  p=>p.adapter='work.mjs',
  p=>p.skill_runtime.tool_isolation='none',
  p=>p.skill_runtime.activities.report.checker.command='@codex',
 ]){
  const invalid=apiPairFixture();change(invalid.doc.profile);
  expect(invalid.parse).toThrow('foundation_workflow_agent_binding_invalid');
 }
 const wrongKind=apiPairFixture();
 wrongKind.release.payload.components.find(c=>c.path==='skills/create-report/SKILL.md').kind='code';
 expect(wrongKind.parse).toThrow('foundation_workflow_agent_binding_invalid');
});
