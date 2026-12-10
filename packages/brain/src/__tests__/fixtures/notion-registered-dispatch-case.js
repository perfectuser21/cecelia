import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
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
        const claimed = await api.request('/workflow-foundation/claim', { machine_id, task_id: first.taskId });
        expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
        const { job } = claimed.body;
        expect(job.managed_binding).toEqual({key:'pooled-device',tenant_id:'fixture-operator'});
        expect(job.input.binding_key).toBe('pooled-device');
        const runtime_revision = 'f'.repeat(64);
        const contract = JSON.parse(fixture.profileDocument).contract;
        const { definition_sha256 } = preparedFoundationRun(job, contract, runtime_revision);
        const ready = await api.request('/workflow-foundation/tasks/' + first.taskId + '/ready', {
          machine_id, run_id: job.run_id, profile_document: fixture.profileDocument, runtime_revision, definition_sha256,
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
