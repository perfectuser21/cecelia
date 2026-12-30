/** 可信发布入口验证已声明固定宿主全集；不执行被测仓库自己的校验代码。 */
import yaml from 'js-yaml';
import {createHash} from 'node:crypto';
import {readFixedGitFile,readFixedImplementationBinding} from '../../packages/brain/src/workflow-authoring/fixed-git-source.js';
import {validateImplementationBindings} from '../../packages/brain/src/lib/implementation-bindings.js';
import {CENTRAL_REPO,centralContractPath} from '../../packages/brain/src/lib/central-workflow-bundle.js';
import {loadCentralPlans} from '../../packages/brain/src/lib/central-workflow-contracts.js';
import {implementationSourceOwners} from '../../packages/brain/src/lib/implementation-ci-snapshot.js';
import {resolveAgentWorkflowSkills} from '../../packages/brain/src/workflow-foundation/contracts.js';
import {archivedActivitySkill,pilotPlanHash} from '../../packages/brain/src/lib/pilot-release-verification.js';
import {parseWorkflowSkillPins} from './workflow-skill-pins.mjs';
const REPO='perfectuser21/zenithjoy-workspace',SKILLS='services/phone-adb-controller/skills/';
const SHARED_READBACK='services/phone-adb-controller/registered-activity/business-readback-verifier.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const same=(a,b)=>pilotPlanHash(a)===pilotPlanHash(b);
const key=b=>JSON.stringify([b.kind,b.repo,b.revision,b.path,b.digest]);
const safe=p=>typeof p==='string'&&/^[-A-Za-z0-9_./]+$/.test(p)&&!p.startsWith('/')&&!p.split('/').some(x=>!x||x==='.'||x==='..');
const need=(v,suffix)=>{if(!v)throw Object.assign(Error('PILOT_FOUNDATION_'+suffix),{code:'PILOT_FOUNDATION_'+suffix});};
const host=b=>b?.purpose==='foundation_host';
async function workflowPins(revision,options){
 const source={repo:REPO,revision,path:'product-map/workflow-skill-sources.json'};
 const reader=options?.readFile??options?.readBusinessFile;
 const text=reader?await reader(source,{allowMissing:true}):await readFixedGitFile(source,{...options,allowMissing:true});
 need(text===null||((typeof text==='string'||Buffer.isBuffer(text))&&Buffer.byteLength(text)<=1024*1024),'SKILL_ORIGIN');
 return parseWorkflowSkillPins(text);
}
function declaration(b){
 const keys=['digest','kind','path','purpose','repo','revision',...(b?.resolved_source?['resolved_source']:[])].sort();
 need(b&&same(Object.keys(b).sort(),keys)&&host(b),'DECLARATION');
 need(!b.resolved_source||b.kind==='skill','DECLARATION');
 return b;
}
async function verifyNativeOrigin({profile,definition,ref,workflow,components,lock,read}){
 const p=profile.profile,agent=p.workflow_agent;
 need(profile.schema_version===1&&profile.contract?.workflow===workflow
  &&definition?.protocol==='commander-foundation-v1'&&definition.profile===ref.path
  &&same(agent,definition.workflow_agent??null)&&agent&&typeof agent==='object'
  &&Object.keys(agent).every(k=>['workflow_skill','support_files','result_verifier'].includes(k))
  &&(agent.result_verifier===undefined||agent.result_verifier===SHARED_READBACK)
  &&Object.keys(p).every(k=>['commander','workflow_agent','skill_runtime','skill_source','files'].includes(k))
  &&same(p.skill_source??null,{repository:lock.repository,revision:lock.revision})
  &&same(Object.keys(p.skill_runtime).sort(),['activities']),'SKILL_ORIGIN');
 const activities=Object.values(p.skill_runtime.activities);
 need(activities.every(a=>a&&same(Object.keys(a),['skill'])&&safe(a.skill)&&a.skill.endsWith('/SKILL.md')),'SKILL_ORIGIN');
 const skills=[agent.workflow_skill,...activities.map(a=>a.skill)];
 const declared=new Set([...skills,...(agent.support_files??[])]);
 for(const file of new Set(skills)){
  const binding=components.find(b=>b.path===file&&b.kind==='skill');
  need(binding&&binding.resolved_source?.repo===lock.repository&&binding.resolved_source.revision===lock.revision,'SKILL_ORIGIN');
  const bytes=await read(binding);
  const front=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(bytes.toString('utf8'));
  const support=front?yaml.load(front[1],{schema:yaml.JSON_SCHEMA})?.metadata?.support_files??[]:[];
  need(Array.isArray(support)&&support.every(path=>safe(path)&&/\.(?:json|md)$/.test(path)),'SKILL_ORIGIN');
  for(const path of support)declared.add(path);
 }
 need(components.filter(c=>c.kind==='skill').every(c=>c.resolved_source?.repo===lock.repository&&c.resolved_source.revision===lock.revision),'SKILL_ORIGIN');
 need([...declared].every(path=>safe(path)&&path.startsWith(SKILLS)),'SKILL_ORIGIN');
 if(agent.result_verifier===SHARED_READBACK){
  const binding=components.find(b=>b.kind==='code'&&b.path===SHARED_READBACK);
  need(binding&&binding.repo===ref.repo&&binding.revision===ref.revision&&sha(await read(binding))===p.files[SHARED_READBACK],'SKILL_ORIGIN');
  declared.add(SHARED_READBACK);
 }
 need(same([...declared].sort(),Object.keys(p.files).sort()),'SKILL_ORIGIN');
 resolveAgentWorkflowSkills(p,components,ref,profile.playbook);
}
async function verifySkillOrigin({doc,ref,profile,workflow,lock,components,read}){
 const p=profile.profile;
 const definition=doc.implementation?.foundation_registration;
 if(Object.hasOwn(p,'workflow_agent')||Object.hasOwn(definition??{},'workflow_agent')){
  const declared=definition?.workflow_agent;
  need(declared&&p.workflow_agent&&same(declared,p.workflow_agent),'SKILL_ORIGIN');
  if(declared.result_verifier===SHARED_READBACK||(!Object.hasOwn(declared,'resource_provider')&&!Object.hasOwn(declared,'result_verifier'))){
   return verifyNativeOrigin({profile,definition,ref,workflow,components,lock,read});
  }
  // 旧发布在登记时明确冻结了宿主钩子，并仍使用原适配器合同。
  resolveAgentWorkflowSkills(p,components,ref,profile.playbook);
 }
 const registered=p.registered_activity;
 if(!definition&&!Object.hasOwn(p,'registered_activity')&&!Object.hasOwn(p,'skill_source')){
  need(p.leadgen?.method_repository===lock.repository&&p.leadgen?.method_revision===lock.revision,'SKILL_ORIGIN');
  return;
 }
 const source=p.skill_source;
 need(definition?.protocol==='commander-foundation-v1'&&definition.profile===ref.path
  &&profile.schema_version===1&&profile.contract?.workflow===workflow&&p.skill_runtime.tool_isolation==='registered_only'
  &&registered?.resource_scope===definition.resource_scope&&typeof registered?.resource_scope==='string'&&registered.resource_scope.length>0
  &&registered.binding_env_prefix===definition.binding_env_prefix&&/^[A-Z][A-Z0-9_]{0,63}$/.test(registered.binding_env_prefix??'')
  &&!Object.hasOwn(p,'leadgen')&&source&&same(Object.keys(source).sort(),['repository','revision'])
  &&source.repository===lock.repository&&source.revision===lock.revision,'SKILL_ORIGIN');
 const capabilities=registered.capabilities;
 need(capabilities&&typeof capabilities==='object'&&!Array.isArray(capabilities)
  &&[p.adapter,...Object.values(capabilities)].every(path=>safe(path)&&Object.hasOwn(p.files,path)),'SKILL_ORIGIN');
}
async function verifyCentralFoundation(snapshot,options){
 const {revision,definitions}=snapshot,{workflows,activities}=definitions;
 need(snapshot.scope==='zenithjoy'&&workflows.length>0&&snapshot.canonical?.workflows?.length===workflows.length
  &&snapshot.source_registry?.workflows?.filter(w=>w.status!=='retired').length===workflows.length,'REGISTRATION');
 const plans=await loadCentralPlans(implementationSourceOwners(snapshot),revision,options);
 const byWorkflow=new Map(workflows.map(row=>[row.workflow_id,row]));
 const byActivity=new Map(activities.map(row=>[row.payload.definition_key,row]));
 need(plans.length===workflows.length&&byWorkflow.size===workflows.length
  &&byActivity.size===activities.length,'ACTIVITY_SET');
 const approved=new Set(),seen=new Set();
 const fixed=(row,path)=>row?.source_repo===CENTRAL_REPO&&row.source_commit===revision&&row.source_path===path;
 for(const plan of plans){
  const owner=plan.workflow,row=byWorkflow.get(owner.id),payload=row?.payload;
  need(fixed(row,owner.source_path)&&payload.workflow_id===owner.id&&payload.key===owner.key
   &&payload.capability_id===owner.capability_id&&same(payload.contract??null,plan.contract)
   &&payload.activities?.length===plan.activities.length,'WORKFLOW_CONTRACT');
  for(const [i,item] of plan.activities.entries()){
   const {from,...contract}=item.activity,ref=payload.activities[i],a=byActivity.get(from+'.'+contract.key);
   need(fixed(a,centralContractPath(from))&&a.payload.activity_id===a.activity_id
    &&ref?.activity_version_id===a.id&&ref.activity_id===a.activity_id&&ref.slot_key===contract.key
    &&ref.sequence_no===item.sequence_no&&ref.source_ref===item.source_ref,'ACTIVITY');
   if(seen.has(a))continue;
   seen.add(a);
   need(same(a.payload.contract??null,contract),'ACTIVITY_CONTRACT');
   const steps=a.payload.steps;
   need(Array.isArray(steps)&&steps.length===contract.steps?.length&&steps.every((s,j)=>
    s.locator?.activity_id===a.activity_id&&s.locator.step_key===contract.steps[j].key
    &&same(s.contract??null,contract.steps[j])),'STEP_CONTRACT');
   const bindings=a.payload.implementation_bindings;
   need(Array.isArray(bindings)&&same(bindings,item.bindings),'COMPONENT_SET');
   for(const b of bindings)if(b.kind==='code'||b.kind==='skill')approved.add(b);
  }
 }
 need(seen.size===activities.length,'ACTIVITY_SET');
 return approved;
}
export async function verifyPilotFoundationBindings(snapshot,sourceOptions){
 if(snapshot.repo===CENTRAL_REPO)return verifyCentralFoundation(snapshot,sourceOptions);
 const approved=new Set(),activities=snapshot.definitions.activities;
 const read=async b=>(await readFixedImplementationBinding(b,sourceOptions)).bytes;
 let pins;
 for(const workflow of snapshot.definitions.workflows){
  const doc=workflow.payload.contract;
  if(doc?.runtime?.kind!=='commander-foundation-v1')continue;
  const ref=doc.runtime.profile_ref;
  need(snapshot.repo===REPO&&ref?.repo===REPO&&/^[a-f0-9]{40}$/.test(ref.revision??'')&&safe(ref.path)&&/^sha256:[a-f0-9]{64}$/.test(ref.digest??''),'PROFILE');
  const bytes=await read({kind:'code',...ref});need('sha256:'+sha(bytes)===ref.digest,'PROFILE_DIGEST');
  const profile=JSON.parse(bytes),p=profile.profile;
  need(p?.files&&typeof p.files==='object'&&!Array.isArray(p.files)&&p.skill_runtime?.activities&&Array.isArray(doc.activities),'PROFILE');
  const expected=[{kind:'code',...ref},...Object.entries(p.files).map(([path,digest])=>{
   need(safe(path)&&/^[a-f0-9]{64}$/.test(digest),'PROFILE');return {kind:path.startsWith(SKILLS)?'skill':'code',repo:REPO,revision:ref.revision,path,digest:'sha256:'+digest};
  })],wanted=new Set(expected.map(key));
  const refs=workflow.payload.activities;
  const slots=doc.activities.map(a=>a.key??a.ref?.split('.')[1]);
  need(new Set(slots).size===slots.length&&same(profile.contract?.activities?.map(a=>a.key),slots)
   &&same(Object.keys(p.skill_runtime.activities).sort(),[...slots].sort())&&refs?.length===slots.length,'ACTIVITY_SET');
  const lock=async revision=>JSON.parse(await read({kind:'code',repo:REPO,revision,path:'.skills-source.json'}));
  const old=await lock(ref.revision),current=await lock(snapshot.revision);
  pins??=await workflowPins(snapshot.revision,sourceOptions);
  const name=workflow.payload.key;
  const revision=Object.hasOwn(pins,name)?pins[name]:current.revision;
  need(['version','repository','profile','loader_sha256'].every(k=>old[k]!==undefined&&old[k]===current[k])
   &&typeof current.revision==='string'&&/^[a-f0-9]{40}$/.test(current.revision)
   &&old.revision===revision,'SKILL_ORIGIN');
  const collected=[];
  for(let i=0;i<doc.activities.length;i++){
   const item=doc.activities[i],link=refs[i];
   const matches=activities.filter(a=>a.id===link?.activity_version_id&&a.activity_id===link.activity_id);
   need(matches.length===1&&link.slot_key===slots[i]&&(link.source_ref??null)===(item.ref??null),'ACTIVITY');
   const a=matches[0],contract=a.payload.contract,bindings=a.payload.implementation_bindings??[];
   need(contract?.key===slots[i]&&a.payload.definition_key===(item.ref??`${workflow.payload.key}.${item.key}`),'ACTIVITY');
   if(!item.ref){
    need(same(contract,item),'ACTIVITY_CONTRACT');
    const declared=(item.implementation_bindings??[]).filter(host).map(declaration);
    const normalized=bindings.filter(b=>host(b)||host(b.raw));
    need(normalized.length===declared.length,'DECLARATION');
    for(const b of normalized){
     need(host(b)&&host(b.raw)&&b.scope==='activity'&&b.status==='verified'&&b.field==='implementation_bindings'
      &&Number.isInteger(b.index)&&same(b.raw,item.implementation_bindings[b.index])
      &&key(b)===key(b.raw)&&b.content_sha256===b.digest?.slice(7),'DECLARATION');
     need(declared.filter(d=>key(d)===key(b)).length===1,'DECLARATION');collected.push(b);
    }
   }
   const skills=bindings.filter(b=>b.kind==='skill'&&!host(b));
   need(skills.length===1,'BUSINESS_SKILL');const b=skills[0],executed=p.skill_runtime.activities[slots[i]]?.skill;
   const currentSkill=b.revision===snapshot.revision&&b.raw?.revision==='contract';
   need(b.repo===REPO&&(currentSkill?(item.ref||revision===current.revision):archivedActivitySkill(snapshot.definitions.workflows,a,b,activities))
    &&b.status==='verified'&&b.scope==='activity'
    &&executed===b.path&&p.files[executed]===b.digest?.slice(7),'EXECUTED_SKILL');
   const content=await read(b);
   need(sha(content)===p.files[executed],'EXECUTED_SKILL');
   if(!currentSkill&&!item.ref){
    const [actual]=await validateImplementationBindings({implementation_bindings:[b.raw]},async()=>content.toString('utf8'));
    need(actual.status==='verified'&&actual.name===b.name&&actual.version===b.version,'EXECUTED_SKILL');
    approved.add(b);
   }
  }
  need(wanted.size===expected.length&&collected.length===wanted.size&&new Set(collected.map(key)).size===collected.length
   &&collected.every(b=>wanted.has(key(b))),'COMPONENT_SET');
  await verifySkillOrigin({doc,ref,profile,workflow:workflow.payload.key,lock:old,components:collected,read});
  for(const b of collected)approved.add(b);
 }
 for(const a of activities)for(const b of a.payload.implementation_bindings??[])
  if(host(b)||host(b.raw))need(approved.has(b),'UNDECLARED_COMPONENT');
 return approved;
}
