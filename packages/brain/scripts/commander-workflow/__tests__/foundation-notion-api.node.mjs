import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {notionFoundationSelection,dispatchNotionFoundation} from '../../../src/notion-foundation-dispatch.js';
import {ENGLISH_TASKS_DB} from '../../../src/notion-leadgen-dispatch.js';

test('中文 Workflow 派单使用已观测的生产版本并保留双语来源，拒绝正文覆盖租户',async()=>{
 const pageId=randomUUID(),zhPageId=randomUUID(),originDatabaseId=randomUUID(),taskId=randomUUID();
 const key=notionFoundationSelection('任务 [workflow:api-report]').key;
 const scope={source_database_id:originDatabaseId,source_tenant_id:'fixture',tenant_id:'tenant',machine_id:'host',repo:'fixture/workflow'};
 const workflow_id=randomUUID(),release_id=randomUUID();
 const pool={query:async(_sql,[targets,workflow])=>{
  assert.deepEqual(targets,['host/api-report']);
  assert.equal(workflow,'api-report');
  return {rows:[{workflow_id,release_id,target:targets[0],runtime:{profile_ref:{repo:scope.repo}}}]};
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
  nativeScope:{machine_id:scope.machine_id,repo:scope.repo}});
 await assert.rejects(dispatchNotionFoundation(pool,{...order,body:'{"tenant_id":"other"}'},services),
  {code:'notion_foundation_input_invalid'});
 assert.equal(calls.length,1);
});
