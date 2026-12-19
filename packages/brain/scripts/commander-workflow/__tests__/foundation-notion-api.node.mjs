import test from 'node:test';
import {byteHash,parseFoundationProfile} from '../../../src/workflow-foundation/contracts.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {notionFoundationSelection,dispatchNotionFoundation} from '../../../src/notion-foundation-dispatch.js';
import {ENGLISH_TASKS_DB} from '../../../src/notion-leadgen-dispatch.js';

function publishedPair(repo,key) {
 const main='report/SKILL.md',child='digest/SKILL.md';
 const files=Object.fromEntries([main,child,'tool.mjs','check.mjs','tools.txt'].map(path=>[path,byteHash(path)]));
 const profile={files,commander:{provider:'openai_agents',model:'fixture'},skill_runtime:{
  workflow_skill:main,activity_provider:'openai_agents',tool_isolation:'registered_only',tools:'tools.txt',
  host_tools:{command:'@node',entry:'tool.mjs'},activities:{digest:{skill:child,checker:{command:'@node',entry:'check.mjs'}}}}};
 const contract={workflow:key,activities:[{key:'digest',order:1,budget:{max_duration_s:15,heartbeat_s:1},
  acceptance:{description:'独立读回摘要'},failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:['unknown']}},
  runtime:{phase:'source',protocol:'json-stdio-v1',entry:'tool.mjs',executor_kind:'agent'}}]};
 const text=JSON.stringify({schema_version:1,contract,profile});
 const ref={repo,path:'profile.json',revision:'a'.repeat(40),digest:'sha256:'+byteHash(text)};
 const components=[{...ref,kind:'code'},...Object.entries(files).map(([path,hash])=>({...ref,
  path,digest:'sha256:'+hash,kind:path.endsWith('SKILL.md')?'skill':'code'}))];
 const workflow={payload:{key,activities:[{slot_key:'digest'}]}};
 return {text,ref,components,workflow,main,child};
}

test('中文 Notion 派单选定 API 发布版本，主子 Skill 的版本和内容都必须匹配',async()=>{
 const pageId=randomUUID(),zhPageId=randomUUID(),originDatabaseId=randomUUID(),taskId=randomUUID();
 const key=notionFoundationSelection('任务 [workflow:api-report]').key;
 const scope={source_database_id:originDatabaseId,source_tenant_id:'fixture',tenant_id:'tenant',machine_id:'host',repo:'fixture/workflow'};
 const workflow_id=randomUUID(),release_id=randomUUID();
 const pair=publishedPair(scope.repo,key);
 const pool={query:async(_sql,[targets,workflow])=>{
  assert.deepEqual(targets,['host/api-report']);
  assert.equal(workflow,'api-report');
  return {rows:[{workflow_id,release_id,target:targets[0],environment:'production',runtime:{profile_ref:pair.ref}}]};
 }};
 const order={key,pageId,zhPageId,originDatabaseId,sourceDatabaseId:ENGLISH_TASKS_DB,sourceTenantId:'fixture',
  scopesJson:JSON.stringify([scope]),body:'{"challenge":"42"}'};
 const calls=[];
 const services={createTask:async(_pool,request,origin)=>{
  calls.push({request,origin});
  return {task:{id:taskId}};
 }};
 const result=await dispatchNotionFoundation(pool,order,services);
 assert.equal(result.taskId,taskId);
 assert.deepEqual(calls[0].request,{workflow_id,release_id,idempotency_key:pageId,title:undefined,input:{challenge:'42'}});
 assert.deepEqual(calls[0].origin.notionFoundation,{pageId,zhPageId,tenantId:scope.tenant_id,workflowKey:key,
  executionMode:'auto',resolvedAuthMode:'api-only',
  nativeScope:{machine_id:scope.machine_id,repo:scope.repo,environment:'production'}});
 const releases=new Map([[release_id,pair]]);
 const selected=releases.get(calls[0].request.release_id);
 const parse=components=>parseFoundationProfile(selected.text,{profile_ref:selected.ref},{payload:{components}},selected.workflow);
 const {profile}=parse(selected.components);
 assert.equal(profile.commander.provider,'openai_agents');
 assert.equal(profile.skill_runtime.workflow_skill,pair.main);
 assert.equal(profile.skill_runtime.activities.digest.skill,pair.child);
 for(const path of [pair.main,pair.child]){
  for(const drift of [{revision:'b'.repeat(40)},{digest:'sha256:'+byteHash('changed')}]){
   const changed=selected.components.map(c=>c.path===path?{...c,...drift}:c);
   assert.throws(()=>parse(changed),{code:'foundation_workflow_agent_binding_invalid'});
  }
 }
 await assert.rejects(dispatchNotionFoundation(pool,{...order,body:'{"tenant_id":"other"}'},services),
  {code:'notion_foundation_input_invalid'});
 assert.equal(calls.length,1);
});
