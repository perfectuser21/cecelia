import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { dispatchNotionFoundation } from '../notion-foundation-dispatch.js';
import { ENGLISH_TASKS_DB } from '../notion-leadgen-dispatch.js';

it.each([
  ['production', '自动', 'auto', 'api-only'],
  ['staging', '自动', 'auto', 'subscription'],
  ['production', '订阅', 'subscription', 'subscription'],
  ['staging', 'API', 'api-only', 'api-only'],
])('公开派单入口 %s %s 按已观测的发布版本选择，入账和接单回执一致', async (environment, choice, execution_mode, resolved_auth_mode) => {
  const scope = {source_database_id: ENGLISH_TASKS_DB, source_tenant_id:'team', tenant_id:'tenant',
    machine_id:'studio', repo:'org/skills', environment};
  const release = {target:'studio/demo', environment, workflow_id:randomUUID(), release_id:randomUUID(),
    runtime:{profile_ref:{repo:scope.repo},input_schema:{properties:{}}}};
  const order = {key:'demo', pageId:randomUUID(), title:'演练', body:'{}', sourceDatabaseId:ENGLISH_TASKS_DB,
    sourceTenantId:'team', scopesJson:JSON.stringify([scope]), modeProperty:{select:{name:choice}}};
  const taskId = randomUUID();
  const result = await dispatchNotionFoundation({query:async()=>({rows:[release]})}, order, {
    createTask:async (_db, input, {notionFoundation: binding}) => {
      expect(input.release_id).toBe(release.release_id);
      expect(input.input).not.toHaveProperty('resolved_auth_mode');
      expect(binding.executionMode).toBe(execution_mode);
      expect(binding.resolvedAuthMode).toBe(resolved_auth_mode);
      return {task:{id:taskId,payload:{execution_mode:binding.executionMode,resolved_auth_mode:binding.resolvedAuthMode}}};
    },
  });
  expect(result).toEqual({taskId,kind:'workflow_dispatch',execution_mode,resolved_auth_mode});
});
