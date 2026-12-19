import {afterAll,afterEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {dispatchNotionFoundation} from '../../notion-foundation-dispatch.js';
import {ENGLISH_TASKS_DB} from '../../notion-leadgen-dispatch.js';
import {foundationHttpFixture} from '../fixtures/workflow-foundation-http.js';

vi.hoisted(() => {
 if (process.env.CI !== 'true' || !process.env.TEST_DB_URL) return;
 const target = new URL(process.env.TEST_DB_URL);
 if (!['postgres:', 'postgresql:'].includes(target.protocol) ||
     !['localhost', '127.0.0.1'].includes(target.hostname) ||
     target.pathname !== '/cecelia_scratch' || target.search || target.hash) {
   throw Error('foundation_fixture_requires_local_scratch');
 }
 vi.stubEnv('DB_NAME', 'cecelia_scratch');
 vi.stubEnv('DB_HOST', target.hostname);
 vi.stubEnv('DB_PORT', target.port || '5432');
 vi.stubEnv('DB_USER', decodeURIComponent(target.username));
 vi.stubEnv('DB_PASSWORD', decodeURIComponent(target.password));
});
afterAll(() => vi.unstubAllEnvs());

let fixture;
afterEach(async()=>{await fixture?.close();fixture=null;});
const route='/workflow-foundation/operator/tasks';

it('本机入口以已配置的租户及发布绑定创建同一任务，经原 Worker 完成，禁止覆盖与跨入口重放',async()=>{
 fixture=await foundationHttpFixture();
 const notionRelease=(await fixture.publish({environment:'production',target:'notion-host/'+fixture.key})).release;
 const {registration,release}=await fixture.publish({environment:'production'});
 expect(notionRelease.id).not.toBe(release.id);
 const tenant=randomUUID(),workflow=fixture.key;
 const binding={workflow_id:registration.workflow_id,release_id:release.id,tenant_id:tenant,
   source_tenant_id:'operator-company',fixed_input:{label:'现有授权字段'}};
 const configure=value=>{fixture.env.FOUNDATION_OPERATOR_BINDINGS=JSON.stringify({[workflow]:value});};
 fixture.env.NOTION_FOUNDATION_BINDINGS=JSON.stringify({[workflow]:{...binding,release_id:notionRelease.id}});
 configure(binding);
 const input={workflow_key:workflow,idempotency_key:'request-key',input:{},expected_release_id:release.id};
 const savedToken=process.env.CECELIA_INTERNAL_TOKEN;
 try {
   delete process.env.CECELIA_INTERNAL_TOKEN;
   expect((await fixture.request(route,input,{auth:false})).status).toBe(503);
 } finally {process.env.CECELIA_INTERNAL_TOKEN=savedToken;}
 delete fixture.env.FOUNDATION_OPERATOR_SOURCE_TENANT_ID;
 expect((await fixture.request(route,input)).status).toBe(400);
 fixture.env.FOUNDATION_OPERATOR_SOURCE_TENANT_ID='operator-company';
 delete fixture.env.FOUNDATION_OPERATOR_BINDINGS;
 expect((await fixture.request(route,input)).status).toBe(400);
 configure(binding);
 fixture.env.NOTION_TENANT_MAP=JSON.stringify({'d5bc40c2-ba63-82ef-965a-8153b7ad81a0':'unrelated'});
 expect((await fixture.request(route,{...input,expected_release_id:randomUUID()})).status).toBe(409);
 expect((await fixture.request(route,input,{auth:false})).status).toBe(401);
 const direct=await fixture.request('/workflow-foundation/tasks',{
   workflow_id:registration.workflow_id,release_id:release.id,input:binding.fixed_input,idempotency_key:'request-key'});
 expect(direct.status).toBe(201);
 const attempts=await Promise.all([fixture.request(route,input),fixture.request(route,input)]);
 expect(attempts.map(r=>r.status).sort()).toEqual([200,201]);
 const task=attempts[0].body.task;
 expect(attempts[1].body.task.id).toBe(task.id);
 expect(task.id).not.toBe(direct.body.task.id);
 expect(task).toMatchObject({tenant_id:tenant,payload:{source:'operator_foundation',workflow_key:workflow,
   workflow_definition:{release_id:release.id},workflow_input:binding.fixed_input}});
 expect(task.payload).not.toHaveProperty('notion_page_id');
 const notion=await dispatchNotionFoundation(fixture.pool,{key:workflow,pageId:randomUUID(),title:'旧版本',
   sourceDatabaseId:ENGLISH_TASKS_DB,sourceTenantId:'operator-company',body:'{}',
   bindingJson:fixture.env.NOTION_FOUNDATION_BINDINGS});
 const notionTask=(await fixture.pool.query('SELECT payload FROM tasks WHERE id=$1',[notion.taskId])).rows[0];
 expect(notionTask.payload).toMatchObject({source:'notion_foundation',workflow_definition:{release_id:notionRelease.id}});
 for(const patch of [{release_id:release.id},{tenant_id:tenant},{input:{label:'替换'}},{input:{binding_key:'另一设备'}}]){
   expect((await fixture.request(route,{...input,...patch})).status).toBe(400);
 }
 configure({...binding,tenant_id:randomUUID()});
 expect((await fixture.request(route,input)).status).toBe(409);
 configure({...binding,source_tenant_id:'未授权来源'});
 expect((await fixture.request(route,input)).status).toBe(400);
 configure({...binding,source_tenant_id:'alternate-source'});
 fixture.env.FOUNDATION_OPERATOR_SOURCE_TENANT_ID='alternate-source';
 expect((await fixture.request(route,input)).status).toBe(409);
 fixture.env.FOUNDATION_OPERATOR_SOURCE_TENANT_ID='operator-company';
 configure(binding);
 expect((await fixture.worker(task.id).done).code).toBe(0);
 const row=(await fixture.pool.query('SELECT status,tenant_id,result FROM tasks WHERE id=$1',[task.id])).rows[0];
 expect(row).toMatchObject({status:'completed',tenant_id:tenant,result:{foundation_runner:{task_id:task.id,machine_id:'fixture-host',definition:{release_id:release.id}}}});
 expect(row.result.foundation_runner.run.run_id).toBe(row.result.foundation_runner.run_id);
 const newer=(await fixture.publish({environment:'production'})).release;
 expect(newer.id).not.toBe(release.id);
 const count=async()=>(await fixture.pool.query('SELECT count(*) FROM tasks')).rows[0].count;
 const before=await count();
 const stale=await fixture.request(route,{...input,idempotency_key:'stale-observation'});
 expect(stale).toMatchObject({status:409,body:{error:'foundation_release_not_ready'}});
 expect(await count()).toBe(before);
},90000);
