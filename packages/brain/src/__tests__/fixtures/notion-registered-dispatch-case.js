import * as transport from '../../recurring-notion-sync.js';
import { ingestDelegatedPage } from '../../notion-push-sync.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { preparedFoundationRun } from '../../workflow-foundation/contracts.js';
import { dispatchNotionFoundation } from '../../notion-foundation-dispatch.js';
import { ENGLISH_TASKS_DB } from '../../notion-leadgen-dispatch.js';
import { foundationHttpFixture } from './workflow-foundation-http.js';
import { FOUNDATION_FIXTURE_REPO } from './workflow-foundation-db.js';

// 一个不可变来源范围供每次发布使用。它不含 workflow key、release ID 或 Skill 名称。
const originDatabaseId = 'c69c40c2-ba63-8271-badf-01c5410d8929';
const scopesJson = JSON.stringify([{
  source_database_id: originDatabaseId,
  source_tenant_id: 'fixture-source',
  tenant_id: 'fixture-operator',
  machine_id: 'fixture-host',
  fixed_input: {binding_key:'pooled-device'},
  repo: FOUNDATION_FIXTURE_REPO,
}]);

it('中文来源按注册 key 派单，两个已发布流程共用一套库、租户和主机授权', async () => {
  const keys = ['checksum_', 'word_count_'].map(prefix => prefix + randomUUID().slice(0, 8));
  const fixtures = [];
  try {
    fixtures.push(await foundationHttpFixture({ workflowKey: keys[0], nativeChallenge: true, managedBinding: true }));
    const published = [await fixtures[0].publish({ environment: 'production' })];
    fixtures.push(await foundationHttpFixture({
      workflowKey: keys[1], sharedDatabase: fixtures[0], revision: 'c'.repeat(40),
    }));
    published.push(await fixtures[1].publish({ environment: 'production' }));
    for (const [index, key] of keys.entries()) {
      const fixture = fixtures[0];
      const { registration, release } = published[index];
      const pageId = randomUUID();
      const zhPageId = randomUUID();
      const challenge = randomUUID().replaceAll('-', '');
      const input = index === 0 ? { challenge } : { label: challenge };
      const order = {
        key, pageId, zhPageId, title: '随机挑战 ' + key, scopesJson,
        sourceDatabaseId: ENGLISH_TASKS_DB, originDatabaseId, sourceTenantId: 'fixture-source',
        body: JSON.stringify(input),
      };
      const dispatch = extra => dispatchNotionFoundation(fixture.pool, { ...order, ...extra });
      await expect(dispatch({ sourceTenantId: 'another-tenant' })).rejects.toThrow();
      await expect(dispatch({ key: 'unknown_' + randomUUID() })).rejects.toThrow();
      await expect(dispatch({body:JSON.stringify({...input,binding_key:'other-device'})})).rejects.toThrow();
      if(index===0)await expect(dispatch({body:JSON.stringify({...input,device_binding:{device_name:'forged'}})})).rejects.toThrow();
      const first = await dispatch({});
      expect(await dispatch({})).toEqual(first);
      const { rows } = await fixture.pool.query(
        "SELECT id,tenant_id,payload FROM tasks WHERE payload->>'notion_page_id'=$1", [pageId]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: first.taskId, tenant_id: 'fixture-operator',
        payload: {
          notion_page_id: pageId, notion_zh_page_id: zhPageId, workflow_key: key, requires_native_agent: true,
          workflow_input: input,
          workflow_definition: { workflow_id: registration.workflow_id, release_id: release.id },
          foundation_request: { machine_id: 'fixture-host' },
        },
      });
      if (index === 0) {
        const api = fixtures[1];
        const machine_id = 'fixture-host';
        const oldWorker = await api.request('/workflow-foundation/claim', { machine_id, task_id: first.taskId });
        expect(oldWorker.body).toEqual({job:null});
        const claimed = await api.request('/workflow-foundation/claim', { machine_id, task_id: first.taskId, auth_routing:true });
        expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
        const { job } = claimed.body;
        expect(job.managed_binding).toEqual({key:'pooled-device',tenant_id:'fixture-operator'});
        expect(job.input.binding_key).toBe('pooled-device');
        const runtime_revision = 'f'.repeat(64);
        const contract = JSON.parse(fixture.profileDocument).contract;
        const { definition_sha256 } = preparedFoundationRun(job, contract, runtime_revision);
        expect(job.resolved_auth_mode).toBe('api-only');
        for(const mode of [undefined,'subscription']){
          const rejected = await api.request('/workflow-foundation/tasks/' + first.taskId + '/ready', {
            machine_id, run_id:job.run_id, profile_document:fixture.profileDocument, runtime_revision, definition_sha256,
            resolved_auth_mode:mode,
          });
          expect(rejected.status).toBe(409);
        }
        const ready = await api.request('/workflow-foundation/tasks/' + first.taskId + '/ready', {
          machine_id, run_id: job.run_id, resolved_auth_mode:'api-only', profile_document: fixture.profileDocument, runtime_revision, definition_sha256,
        });
        expect(ready.status, JSON.stringify(ready.body)).toBe(200);
        const stored = (await fixture.pool.query('SELECT result FROM tasks WHERE id=$1', [first.taskId])).rows[0];
        expect(stored.result.foundation_runner).toMatchObject({
          execution_mode: 'native-parent', run: { definition_sha256 },
        });
      } else {
        // 旧 adapter 收到同一入口的任务后，必须在运行前拒绝它。
        const execution = await fixtures[index].worker(first.taskId).done;
        expect(execution, JSON.stringify(execution)).toMatchObject({ code: 0 });
        const reread = (await fixture.pool.query('SELECT status,result FROM tasks WHERE id=$1', [first.taskId])).rows[0];
        expect(reread.status).toBe('failed');
        expect(reread.result.foundation_runner.run).toBeUndefined();
        expect(reread.result.foundation_reconciliation).toMatchObject({
          reason_code: 'foundation_native_agent_required', dbos_status: 'NOT_STARTED',
        });
      }
    }
  } finally {
    for (const fixture of fixtures.reverse()) await fixture.close();
  }
}, 90000);


it.each(['production','staging'])('受信环境 %s 自动选择且允许按单明确选择，版本与计费冻结', async environment=>{
  const f = await foundationHttpFixture({nativeChallenge:true});
  try {
    await f.publish({environment});
    const source = JSON.parse(scopesJson)[0];
    const dispatch = (pageId,mode,stage=environment) => dispatchNotionFoundation(f.pool, {
      key:f.key, pageId, title:'入口配置测试', sourceDatabaseId:ENGLISH_TASKS_DB, originDatabaseId,
      sourceTenantId:'fixture-source', body:JSON.stringify({challenge:'test'}),
      scopesJson:JSON.stringify([{...source,environment:stage,fixed_input:{}}]),
      modeProperty:{select:{name:mode}},
    });
    const fallback = environment==='production'?'api-only':'subscription';
    await expect(dispatch(randomUUID(),'无效')).rejects.toThrow('notion_execution_mode_invalid');
    await expect(dispatch(randomUUID(),'自动',environment==='production'?'staging':'production')).rejects.toThrow();
    for(const [choice,requested,resolved] of [['自动','auto',fallback],['订阅','subscription','subscription'],['API','api-only','api-only']]){
      const page=randomUUID();
      const {taskId}=await dispatch(page,choice);
      await expect(dispatch(page,choice)).resolves.toEqual({taskId,kind:'workflow_dispatch',execution_mode:requested,resolved_auth_mode:resolved});
      await expect(dispatch(page,choice==='订阅'?'API':'订阅')).rejects.toThrow('foundation_idempotency_conflict');
      const claim={machine_id:'fixture-host',task_id:taskId,auth_routing:true};
      const {job}=(await f.request('/workflow-foundation/claim',claim)).body;
      expect(job.resolved_auth_mode).toBe(resolved);
      expect((await f.request('/workflow-foundation/claim',claim)).body.job).toEqual(job);
      const {payload, context}=(await f.pool.query('SELECT t.payload,r.context FROM tasks t JOIN task_runs r ON r.task_id=t.id WHERE t.id=$1',[taskId])).rows[0];
      for(const record of [payload,context])expect(record).toMatchObject({execution_mode:requested,resolved_auth_mode:resolved});
      expect(payload.workflow_input).toEqual({challenge:'test'});
    }
  } finally {await f.close();}
},30000);

it('中英文派单按原页执行方式入账，拒绝正文冒充身份和未知选项',async()=>{
  const f=await foundationHttpFixture({nativeChallenge:true});
  try {
    await f.publish({environment:'production'});
    const source={...JSON.parse(scopesJson)[0],source_tenant_id:'default',fixed_input:{}};
    const env={NOTION_GTD_DB_ID:originDatabaseId,
      NOTION_FOUNDATION_SCOPES:JSON.stringify([source,{...source,source_database_id:ENGLISH_TASKS_DB}])};
    for(const [zh,name,expected,body] of [
      [true,'订阅','subscription'],[false,'API','api-only'],[false,null,'auto'],
      [false,'unknown',null],[true,'订阅',null,{resolved_auth_mode:'api-only'}],
    ]){
      const id=randomUUID(),zhId=randomUUID(),marker='[workflow:'+f.key+']';
      const description=(zh?'[zh:'+zhId.replaceAll('-','')+'] ':'')+marker;
      const page={id,parent:{type:'database_id',database_id:ENGLISH_TASKS_DB},properties:{
        Name:{title:[{plain_text:'派单'}]},Status:{status:{name:'Delegated'}},
        'Execution Mode':{select:zh?{name:'API'}:name?{name}:null},
        Description:{rich_text:[{plain_text:description}]},
      }};
      const request=vi.spyOn(transport,'notionReq').mockImplementation(async(_token,url,method)=>{
        if(zh&&method==='GET'&&url==='/pages/'+zhId)return {
          id:zhId,parent:{type:'database_id',database_id:originDatabaseId},properties:{
            名称:{title:[{plain_text:'派单'}]},状态:{status:{name:'委派'}},执行方式:{select:{name}},
            备注:{rich_text:[{plain_text:marker}]},OpenClaw任务号:{rich_text:[{plain_text:'en:'+id.replaceAll('-','')}]},
          }};
        if(method==='GET'&&url.split('?')[0]==='/blocks/'+(zh?zhId:id)+'/children'){
          const plain_text=JSON.stringify({challenge:'test',...body});
          return {results:[{type:'paragraph',paragraph:{rich_text:[{plain_text}]}}],has_more:false};
        }
        if(method==='PATCH'&&url==='/pages/'+id)return {id};
        throw Error('unexpected_notion_request');
      });
      try {
        const order=await ingestDelegatedPage(f.pool,'fixture',page,{env});
        expect(order.kind).toBe(expected?'workflow_dispatch':'blocked');
        const {rows}=await f.pool.query("SELECT payload FROM tasks WHERE payload->>'notion_page_id'=$1",[id]);
        expect(rows).toHaveLength(expected?1:0);
        if(expected)expect(rows[0].payload.execution_mode).toBe(expected);
      } finally {request.mockRestore();}
    }
  } finally {await f.close();}
},30000);
