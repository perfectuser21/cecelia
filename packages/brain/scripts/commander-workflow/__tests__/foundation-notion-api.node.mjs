import test from 'node:test';
import assert from 'node:assert/strict';
import {notionFoundationSelection,dispatchNotionFoundation} from '../../../src/notion-foundation-dispatch.js';
import {ENGLISH_TASKS_DB} from '../../../src/notion-leadgen-dispatch.js';
import {resolveAgentWorkflowSkills} from '../../../src/workflow-foundation/contracts.js';

test('Notion 的 Workflow 选择交给发布的 API Skill，原任务页面身份保留',async()=>{
 const task='11111111-1111-4111-8111-111111111111',page='22222222-2222-4222-8222-222222222222';
 const key='api-report',ref={repo:'fixture/workflow',revision:'a'.repeat(40)},file='workflow/SKILL.md',sha='b'.repeat(64);
 const profile={commander:{provider:'openai_agents',model:'fixture-model'},files:{[file]:sha},workflow_agent:{workflow_skill:file}};
 const components=[{kind:'skill',...ref,path:file,digest:'sha256:'+sha}];
 const bindingJson=JSON.stringify({[key]:{workflow_id:task,release_id:task,source_tenant_id:'fixture',tenant_id:'tenant'}});
 const selected=notionFoundationSelection('任务 [workflow:api-report]');let captured;
 const result=await dispatchNotionFoundation({}, {key:selected.key,pageId:page,title:'摘要',sourceDatabaseId:ENGLISH_TASKS_DB,
  sourceTenantId:'fixture',bindingJson,body:'{"challenge":"42"}'}, {createTask:async(_pool,request,origin)=>{
   captured={request,origin,skill:resolveAgentWorkflowSkills(profile,components,ref)};return {task:{id:task}};
  }});
 assert.equal(result.taskId,task);assert.equal(captured.request.release_id,task);
 assert.equal(captured.origin.notionFoundation.pageId,page);assert.equal(captured.skill.workflowSkill.path,file);
});
