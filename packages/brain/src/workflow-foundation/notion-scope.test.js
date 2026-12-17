import {describe, it, expect} from 'vitest';
import {notionScopes, scopedFoundationBinding} from './notion-scope.js';
import {ENGLISH_TASKS_DB} from '../notion-leadgen-dispatch.js';
import {dispatchNotionFoundation,selectedDirectoryWorkflow} from '../notion-foundation-dispatch.js';

const db = '12345678123442348234123456789abc';
const scope = {source_database_id: db, source_tenant_id: 'team', tenant_id: 'tenant', machine_id: 'studio',
  repo: 'org/skills', fixed_input: {company_id: 'mine'}};
const release = {workflow_id:'workflow',release_id:'release',environment:'production',target:'studio/flow',
  runtime:{profile_ref:{repo:scope.repo},input_schema:{properties:{company_id:{type:'string'}}}}};
const results = rows => ({query: async () => ({rows})});

describe('组织的 Notion Skill 接入', () => {
  it('按来源数据库和租户匹配', () => {
    expect(notionScopes(JSON.stringify([scope]),db,'team')).toEqual([scope]);
    expect(notionScopes(JSON.stringify([scope]),db,'foreign')).toEqual([]);
    expect(notionScopes(JSON.stringify([scope]),'456','team')).toEqual([]);
  });
  it('拒绝损坏的配置和机器通配符', () => {
    expect(() => notionScopes('{}',db,'team')).toThrow();
    expect(() => notionScopes(JSON.stringify([{...scope,machine_id:'*'}]),db,'team')).toThrow();
  });
  it('只接受唯一授权目标且冻结仓库和租户', async () => {
    expect(await scopedFoundationBinding(results([release]),'flow',[scope])).toMatchObject({
      release_id:'release', fixed_input:{company_id:'mine'}, tenant_id:'tenant',
      native_scope:{machine_id:'studio',repo:'org/skills'},
    });
    await expect(scopedFoundationBinding(results([release]),'flow',[scope,scope])).rejects.toThrow();
    await expect(scopedFoundationBinding(results([release]),'flow',[{...scope,repo:'other/repo'}])).rejects.toThrow();
  });
  it('研发发布仅可通过 staging 作用域选择，双环境冲突时拒绝', async () => {
    const dev={...scope,environment:'staging'};
    const staged={...release,environment:'staging',release_id:'dev'};
    expect(() => notionScopes(JSON.stringify([{...scope,environment:'unknown'}]),db,'team')).toThrow();
    await expect(scopedFoundationBinding(results([staged]),'flow',[scope])).rejects.toThrow();
    await expect(scopedFoundationBinding(results([release]),'flow',[dev])).rejects.toThrow();
    await expect(scopedFoundationBinding(results([release,staged]),'flow',[scope,dev])).rejects.toThrow();
    expect(await scopedFoundationBinding(results([release,staged]),'flow',[dev])).toMatchObject({
      release_id:'dev',native_scope:{environment:'staging'},
    });
  });
  it('无候选时仅给已有有效旧绑定让路，多个候选仍拒绝', async () => {
    expect(await scopedFoundationBinding(results([]),'flow',[scope],null,true)).toBeNull();
    await expect(scopedFoundationBinding(results([release]),'flow',[scope,scope],null,true)).rejects.toThrow();
  });
  it('仅在选择设备时查询设备主机和校验工作流输入', async () => {
    const phone = {serial:'sample-device',device_page_id:'test'};
    const pool = {query: async sql => ({rows: sql.includes('FROM phone_registry') ? [{host:'physical-host'}] : [release]})};
    await expect(scopedFoundationBinding(pool,'flow',[scope],phone)).rejects.toThrow();
    await expect(scopedFoundationBinding(pool,'flow',[{...scope,phone_registry_host:'physical-host'}],phone))
      .rejects.toThrow('foundation_input_schema_mismatch');
  });
  it('关系只接收正式目录投影的精确编号', async () => {
    const zh = {agentWorkflowIds:['12345678-1234-4234-8234-123456789abc']};
    expect(await selectedDirectoryWorkflow(results([{key:'registered'}]),zh)).toEqual({key:'registered'});
    expect((await selectedDirectoryWorkflow(results([]),zh)).reason).toContain('[workflow:正式键]');
    expect((await selectedDirectoryWorkflow(results([]),{...zh,hasMoreAgentWorkflows:true})).reason).toContain('只选一个');
  });
});

it('宽松输入契约也不能从 Notion 正文注入主 Agent 的设备身份与发送授权', async () => {
  const uuid='12345678-1234-4234-8234-123456789abc';
  const bindingJson=JSON.stringify({flow:{workflow_id:uuid,release_id:uuid,source_tenant_id:'team',
    tenant_id:'tenant',fixed_input:{binding_key:'owned'}}});
  const order={key:'flow',pageId:uuid,title:'资源样本',sourceDatabaseId:ENGLISH_TASKS_DB,sourceTenantId:'team',bindingJson};
  const createTask=async()=>({task:{id:uuid}});
  await expect(dispatchNotionFoundation({}, {...order,body:'{}',modeProperty:{select:{name:'订阅'}}}, {createTask}))
    .rejects.toThrow('notion_execution_mode_invalid');
  for (const field of ['execution_mode','resolved_auth_mode','codex_auth','codex_auth_profiles','CODEX_HOME','resources','managed_binding','managed_resource_assignment','device_binding','authorization_intent','account']) {
    await expect(dispatchNotionFoundation({}, {...order,body:JSON.stringify({[field]:'other'})}, {createTask}))
      .rejects.toThrow('notion_foundation_input_invalid');
  }
  await expect(dispatchNotionFoundation({}, {...order,body:'{"business":{"subject":"例行工作"}}'}, {createTask}))
    .resolves.toEqual({taskId:uuid,kind:'workflow_dispatch'});
});
