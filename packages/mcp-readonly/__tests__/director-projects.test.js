import { expect, it, vi } from 'vitest';
import { managementTools } from '../src/director-management.js';
import { projectTools } from '../src/director-projects.js';
import { readTools } from '../src/director-reads.js';

const areaId = 'bc97d105-001a-4364-89a4-262aa294cbee';
const id = '3d002588-2dcc-45af-ad80-b41a65a904ed';
const row = { id, area_id: areaId, name: '实验项目', payload: 'private' };
const get = vi.fn();
const project = vi.fn();
const tools = projectTools({ areaId, get, project });
function call(name, args = {}) {
  const tool = tools[name];
  return tool.run(tool.inputSchema.parse(args));
}

it('仅返回指定部门并验证返回的身份', async () => {
  get.mockResolvedValueOnce({ id: areaId, name: '工程', payload: 'private' }).mockResolvedValueOnce(row);
  expect(await call('get_department')).toEqual({ id: areaId, name: '工程' });
  expect(get).toHaveBeenCalledWith('tasks/areas/' + areaId);
  await expect(call('get_department')).rejects.toThrow();
});

it('按原始节点翻页，排除子能力、层级未知和跨部门记录', async () => {
  const root = { ...row, parent_journey_id: null };
  get.mockResolvedValueOnce([{ ...row, parent_journey_id: id }, row, { ...root, area_id: id }, root]);
  expect(await call('list_value_streams', { limit: 3 })).toEqual({ value_streams: [], next_offset: 3 });
  get.mockResolvedValueOnce([root]);
  const page = await call('list_value_streams', { limit: 3, offset: 3 });
  expect(get).toHaveBeenCalledWith('value-streams?area_id=' + areaId + '&limit=4&offset=3');
  expect(page).toEqual({ value_streams: [{ id, name: row.name, area_id: areaId }], next_offset: null });
});

it('在分页前按部门和全名查重，不返回原始字段', async () => {
  get.mockResolvedValueOnce([{ ...row, name: row.name + 'A' }, { ...row, area_id: id }, row, row]);
  const page = await call('list_projects', { limit: 1, name: row.name });
  expect(page).toEqual({ projects: [{ id, name: row.name, area_id: areaId }], total: 2, next_offset: 1 });
  expect(get).toHaveBeenCalledWith('projects?area_id=' + areaId);
});

it('只保留简报白名单和有效的 Notion ID，不推断价值流', async () => {
  project.mockResolvedValueOnce({
    ...row, notion_props: { notion_id: id, private: true }, children_count: 4, completed_count: 1,
    brief: { goal: '验证', facts: ['事实'], changelog: ['private'],
      open_questions: [{ text: '待答' }, { text: '已答', closed_by_task: id }] },
  });
  expect(await call('get_project', { project_id: id })).toEqual({
    id, name: row.name, area_id: areaId, notion_id: id, children_count: 4, completed_count: 1,
    brief: { goal: '验证', facts: ['事实'], open_questions: ['待答'] },
  });
  project.mockResolvedValueOnce({ ...row, notion_props: { notion_id: 'private' } });
  expect((await call('get_project', { project_id: id })).notion_id).toBeNull();
  project.mockResolvedValueOnce({ ...row, area_id: id });
  await expect(call('get_project', { project_id: id })).rejects.toThrow();
});

it('通过 get_project 读取服务端 coding 开发目标资格，不暴露路由细节', async () => {
  project.mockResolvedValueOnce({
    ...row,
    coding_goal_submission: {
      allowed: true,
      blockers: [],
      pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
      repo: 'perfectuser21/private',
      execution_profile: 'private-profile',
      credential_file: '/private/token',
    },
  });

  expect(await call('get_project', { project_id: id })).toEqual({
    id, name: row.name, area_id: areaId, notion_id: null, brief: null,
    coding_goal_submission: {
      allowed: false,
      blockers: ['write_disabled'],
      pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
    },
  });

  const writable = projectTools({ areaId, get, project }, {
    DIRECTOR_INTAKE_WRITE: '1', CECELIA_INTERNAL_TOKEN: 'test',
  });
  project.mockResolvedValueOnce({
    ...row,
    coding_goal_submission: {
      allowed: true, blockers: [], pathway: 'brain_codex_dev_pstack', workflow_directory: 'separate',
    },
  });
  expect((await writable.get_project.run({ project_id: id })).coding_goal_submission).toEqual({
    allowed: true, blockers: [], pathway: 'brain_codex_dev_pstack', workflow_directory: 'separate',
  });

  project.mockResolvedValueOnce({
    ...row,
    coding_goal_submission: {
      allowed: false,
      blockers: ['repository_not_admitted'],
      pathway: 'brain_codex_dev_pstack',
      workflow_directory: 'separate',
      other_project: { id: areaId, name: '机密项目' },
      token: '机密',
    },
  });

  const denied = await call('get_project', { project_id: id });
  expect(denied.coding_goal_submission).toEqual({
    allowed: false,
    blockers: ['repository_not_admitted'],
    pathway: 'brain_codex_dev_pstack',
    workflow_directory: 'separate',
  });
  expect(JSON.stringify(denied)).not.toMatch(/other_project|机密|token|execution_profile|credential_file/);

  for (const blocker of ['write_disabled', 'not_authorized', 'grant_expired', 'project_inactive']) {
    project.mockResolvedValueOnce({
      ...row,
      coding_goal_submission: {
        allowed: false, blockers: [blocker], pathway: 'brain_codex_dev_pstack',
        workflow_directory: 'separate', internal_route: 'private',
      },
    });
    const result = await call('get_project', { project_id: id });
    expect(result.coding_goal_submission.blockers).toEqual([blocker]);
    expect(JSON.stringify(result)).not.toContain('internal_route');
  }
});

it('同项目混合状态任务的简报计数与两页任务一致且只返回白名单字段', async () => {
  const taskIds = [
    '25d95b8e-e329-4600-87c6-48e6c53e40a6',
    'f43d42ee-a532-4b50-9581-39dfe8665164',
    '75241912-2a0e-40a2-8cb5-c26a6cc339ac',
  ];
  const tasks = [
    { id: taskIds[0], project_id: id, area_id: areaId, title: '已完成一', status: 'completed', payload: 'private' },
    { id: taskIds[1], project_id: id, area_id: areaId, title: '进行中', status: 'in_progress', result: 'private' },
    { id: taskIds[2], project_id: id, area_id: areaId, title: '已完成二', status: 'completed', metadata: 'private' },
  ];
  const isolatedGet = vi.fn()
    .mockResolvedValueOnce(tasks)
    .mockResolvedValueOnce(tasks.slice(2));
  const isolatedProject = vi.fn().mockResolvedValue({
    ...row, children_count: tasks.length, completed_count: 2, payload: 'private',
  });
  const isolatedTools = {
    ...projectTools({ areaId, get: isolatedGet, project: isolatedProject }),
    ...readTools({ areaId, get: isolatedGet, project: isolatedProject, task: vi.fn() }),
  };
  const isolatedCall = (name, args) => {
    const tool = isolatedTools[name];
    return tool.run(tool.inputSchema.parse(args));
  };

  const summary = await isolatedCall('get_project', { project_id: id });
  const first = await isolatedCall('list_tasks', { project_id: id, limit: 2 });
  const last = await isolatedCall('list_tasks', { project_id: id, limit: 2, offset: first.next_offset });

  expect(summary).toEqual({
    id, name: row.name, area_id: areaId, status: undefined, notion_id: null,
    children_count: 3, completed_count: 2, brief: null,
  });
  expect(first).toEqual({
    items: [
      { id: taskIds[0], project_id: id, area_id: areaId, title: '已完成一', status: 'completed' },
      { id: taskIds[1], project_id: id, area_id: areaId, title: '进行中', status: 'in_progress' },
    ],
    next_offset: 2,
  });
  expect(last).toEqual({
    items: [
      { id: taskIds[2], project_id: id, area_id: areaId, title: '已完成二', status: 'completed' },
    ],
    next_offset: null,
  });
  expect(isolatedGet.mock.calls).toEqual([
    [`tasks?project_id=${id}&limit=3&offset=0`],
    [`tasks?project_id=${id}&limit=3&offset=2`],
  ]);
  const returned = [...first.items, ...last.items];
  expect(returned.map(task => [task.id, task.status])).toEqual([
    [taskIds[0], 'completed'], [taskIds[1], 'in_progress'], [taskIds[2], 'completed'],
  ]);
  expect(new Set(returned.map(task => task.id))).toHaveLength(3);
  expect(JSON.stringify({ summary, first, last })).not.toMatch(/payload|result|metadata|private/);
});

it('拒绝越权输入、任意路径和超限分页', () => {
  expect(() => call('get_department', { area_id: id })).toThrow();
  expect(() => call('get_project', { project_id: '../tasks' })).toThrow();
  expect(() => call('list_projects', { limit: 51 })).toThrow();
  expect(() => call('list_value_streams', { offset: -1 })).toThrow();
});

it('目录按授权项目分页，分开显示当前定义、执行准入、Director 写权限', async () => {
  const entry = { id: areaId, name: '对账', key: 'billing.reconcile', category: 'api',
    status: 'active', current_definition_id: id, admitted: true, allowed: true, reason: 'admitted' };
  const raw = { workflows: [{ ...entry, payload: '机密' }], next_offset: 2, token: '机密' };
  get.mockResolvedValue(raw);
  const args = { project_id: id, limit: 1, offset: 1 };
  expect(await call('list_project_workflows', args)).toEqual({
    workflows: [{ ...entry, allowed: false, reason: 'write_disabled' }], next_offset: 2,
  });
  expect(project).toHaveBeenCalledWith(id);
  expect(get).toHaveBeenCalledWith(
    `workflow-foundation/director/catalog?area_id=${areaId}&project_id=${id}&limit=1&offset=1`);
  const writable = projectTools({ areaId, get, project }, { DIRECTOR_INTAKE_WRITE: '1', CECELIA_INTERNAL_TOKEN: 'test' });
  expect(await writable.list_project_workflows.run(args)).toEqual({ workflows: [entry], next_offset: 2 });
  expect(() => call('list_project_workflows', { ...args, area_id: areaId })).toThrow();
  project.mockRejectedValueOnce(new Error('项目越权'));
  await expect(call('list_project_workflows', args)).rejects.toThrow();
});

it('派发默认关闭，限制调用形状，超时只按原请求回查，不重发', async () => {
  const env = { DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: areaId, CECELIA_INTERNAL_TOKEN: 'isolated-test' };
  expect(managementTools(env).submit_project_goal).toBeUndefined();
  const registry = managementTools({ ...env, DIRECTOR_INTAKE_WRITE: '1' });
  const submit = registry.submit_project_goal;
  const request_id = '3f8aa758-e24f-4be1-b30a-2e8454dcc9af';
  const input = { project_id: id, request_id, kind: 'workflow', goal: '生成汇总', title: '汇总',
    workflow_id: areaId };
  const args = { ...input, confirm: 'QUEUE_AND_EXECUTE' };
  for (const bad of [{ confirm: undefined }, { task_type: 'dev' }, { kind: 'coding' }, { script: '外部' },
    { workflow_id: undefined }, { area_id: id }, { payload: {} }, { device_id: id }, { depends_on: [id] }]) {
    expect(submit.inputSchema.safeParse({ ...args, ...bad }).success).toBe(false);
  }
  const fetch = vi.fn().mockRejectedValueOnce(new Error('超时'))
    .mockResolvedValueOnce(Response.json(row))
    .mockResolvedValueOnce(Response.json({ task_id: id, raw: '机密' }));
  vi.stubGlobal('fetch', fetch);
  try {
    await expect(submit.run(submit.inputSchema.parse(args))).rejects.toThrow();
    const lookup = registry.find_project_request;
    expect(await lookup.run(lookup.inputSchema.parse({ project_id: id, request_id }))).toEqual({ task_id: id });
    expect(fetch.mock.calls.map(([, opt]) => opt.method)).toEqual(['POST', 'GET', 'GET']);
    const base = 'http://127.0.0.1:5221/api/brain/workflow-foundation/director/requests';
    expect(fetch.mock.calls[0][0]).toBe(base);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ ...input, area_id: areaId });
    expect(fetch.mock.calls[2][0]).toBe(`${base}/${request_id}?area_id=${areaId}&project_id=${id}`);
    expect(fetch.mock.calls.map(([, opt]) => opt.headers['X-Internal-Token']))
      .toEqual(['isolated-test', undefined, 'isolated-test']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('编程目标模型参数限于获授权的模型和推理强度', () => {
  const registry = managementTools({ DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: areaId,
    CECELIA_INTERNAL_TOKEN: 'isolated-test', DIRECTOR_INTAKE_WRITE: '1' });
  const schema = registry.submit_project_goal.inputSchema;
  const base = { project_id:id, request_id:'3f8aa758-e24f-4be1-b30a-2e8454dcc9af', kind:'coding',
    goal:'修复任务', title:'修复', confirm:'QUEUE_AND_EXECUTE' };
  for (const model of ['gpt-6.1-terra','gpt-6.1-sol','gpt-6.2-sol','gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra']) {
    for (const reasoning_effort of ['medium','high','xhigh']) {
      expect(schema.safeParse({...base,model,reasoning_effort,coding_task_type:'review'}).success,model).toBe(true);
      expect(schema.safeParse({...base,model,reasoning_effort,service_tier:'fast'}).success,model).toBe(true);
    }
  }
  for (const patch of [{model:'gpt-6.1-astra'},{service_tier:'priority'},{service_tier:'ultrafast'},{kind:'planning',service_tier:'fast'},{service_tier:null},{reasoning_effort:'low'},{director_model_selection:{}}, {reasoning_effort:'high\nmodel=x'}, {kind:'planning',model:'gpt-6.1-terra'}, {coding_task_type:'unexpected'}]) {
    expect(schema.safeParse({ ...base, ...patch }).success).toBe(false);
  }
});

it('发布的派工工具列出已批准的模型与强度并保留单项显式选择', async () => {
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js');
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const {registerManagement}=await import('../src/director-management.js');
  const server=new McpServer({name:'director-test',version:'1'}),client=new Client({name:'caller',version:'1'});
  const registry=managementTools({DIRECTOR_MANAGEMENT_READS:'1',DIRECTOR_AREA_ID:areaId,
    CECELIA_INTERNAL_TOKEN:'isolated-test',DIRECTOR_INTAKE_WRITE:'1'});
  registerManagement(server,{submit_project_goal:registry.submit_project_goal});
  const [caller,receiver]=InMemoryTransport.createLinkedPair();
  await server.connect(receiver);
  const original=globalThis.fetch;
  try {
    await client.connect(caller);
    const {tools:[tool]}=await client.listTools();
    expect(tool.inputSchema.properties.model.enum).toEqual(['gpt-6.1-terra','gpt-6.1-sol','gpt-6.2-sol','gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra']);
    expect(tool.inputSchema.properties.reasoning_effort.enum).toEqual(['medium','high','xhigh']);
    expect(tool.description).toContain('所有编程类型（含 review）默认使用 gpt-6.1-terra 和 medium');
    const input={project_id:id,request_id:'3f8aa758-e24f-4be1-b30a-2e8454dcc9af',kind:'coding',
      goal:'审查变更',title:'独立评审',coding_task_type:'review',model:'gpt-6.3-astra',service_tier:'fast'};
    const calls=[];
    globalThis.fetch=async(url,options)=>{
      calls.push([url,JSON.parse(options.body)]);
      return Response.json({outcome:'queued',reason:'submitted',task_id:id});
    };
    const reply=await client.callTool({name:tool.name,arguments:{...input,confirm:'QUEUE_AND_EXECUTE'}});
    expect(reply.isError).not.toBe(true);
    expect(calls).toEqual([['http://127.0.0.1:5221/api/brain/workflow-foundation/director/requests',{...input,area_id:areaId}]]);
  } finally {globalThis.fetch=original;await client.close();await server.close();}
});
