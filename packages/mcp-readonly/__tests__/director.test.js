import { once } from 'node:events';
import { afterEach, onTestFinished, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import { SignJWT, generateKeyPair, createLocalJWKSet, exportJWK } from 'jose';
import { createDirectorApp } from '../director.js';

const aud = 'director-test';
const email = 'reader@example.invalid';
const iss = 'https://zenithjoy.cloudflareaccess.com';
const assertion = 'Cf-Access-Jwt-Assertion';
const list = { method: 'tools/list' };
const call = (name, args = {}) => ({ method: 'tools/call', params: { name, arguments: args } });
const entry = fileURLToPath(new URL('../director.js', import.meta.url));
let app, jwks, publicKeys, privateKey, valid;

function sign(overrides = {}, key = privateKey, alg = 'RS256') {
  const exp = Math.floor(Date.now() / 1000) + 600;
  return new SignJWT({ iss, aud: [aud], email, exp, ...overrides })
    .setProtectedHeader({ alg, kid: 'fixture' }).sign(key);
}

function rpc(payload, token = valid) {
  const post = request(app).post('/mcp').set('Accept', 'application/json, text/event-stream');
  if (token) post.set(assertion, token);
  return post.send({ jsonrpc: '2.0', id: 1, ...payload });
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicKeys = { keys: [{ ...await exportJWK(pair.publicKey), kid: 'fixture' }] };
  jwks = createLocalJWKSet(publicKeys);
  valid = await sign();
});

beforeEach(() => {
  app = createDirectorApp({ aud, email, jwks });
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([{ DIRECTOR_ACCESS_AUD: aud }, { DIRECTOR_ACCESS_EMAIL: email }])(
  '启动进程缺少任一配置时退出且不打印身份', env => {
    const result = spawnSync(process.execPath, [entry], { env, encoding: 'utf8', timeout: 3000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DIRECTOR_ACCESS_AUD');
    expect(result.stderr).toContain('DIRECTOR_ACCESS_EMAIL');
    expect(result.stdout + result.stderr).not.toContain(email);
  },
);

it('启动入口只监听本机，使用固定 Access 证书验证签名，日志不含身份或签名', async () => {
  vi.stubEnv('DIRECTOR_ACCESS_AUD', aud);
  vi.stubEnv('DIRECTOR_ACCESS_EMAIL', email);
  const listen = vi.spyOn(express.application, 'listen').mockImplementation(function () { app = this; });
  const logs = ['log', 'info', 'warn', 'error', 'debug'].map(key => vi.spyOn(console, key).mockImplementation(() => {}));
  vi.resetModules();
  const original = process.argv;
  try {
    process.argv = [process.execPath, entry];
    await import('../director.js');
  } finally {
    process.argv = original;
  }
  expect(listen).toHaveBeenCalledExactlyOnceWith(8788, '127.0.0.1');
  fetch.mockResolvedValueOnce(Response.json(publicKeys));
  const response = await rpc(list).expect(200);
  expect(response.body.result.tools).toHaveLength(2);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(iss + '/cdn-cgi/access/certs', expect.objectContaining({
    method: 'GET', redirect: 'manual',
  }));
  const denied = await sign({ email: 'another@example.invalid' });
  await rpc(call('get_map_summary'), denied).expect(403);
  expect(fetch).toHaveBeenCalledTimes(1);
  const output = JSON.stringify(logs.map(log => log.mock.calls));
  for (const value of [email, 'another@example.invalid', valid, denied]) {
    expect(output.includes(value)).toBe(false);
  }
});

it('缺少必要配置时拒绝启动', () => {
  expect(() => createDirectorApp({ aud: '', email, jwks })).toThrow();
  expect(() => createDirectorApp({ aud, email: ' ', jwks })).toThrow();
});

it.each([list, call('get_deployment_status')])('$method 拒绝旧认证、明文身份、无效签名和错误声明', async payload => {
  const wrongKey = await generateKeyPair('RS256');
  const otherAlg = await generateKeyPair('PS256');
  const invalid = [
    null, 'malformed', await sign({}, wrongKey.privateKey), await sign({}, otherAlg.privateKey, 'PS256'),
    await sign({ iss: 'https://other.invalid' }), await sign({ aud: 'other' }),
    await sign({ aud: undefined }), await sign({ email: undefined }), await sign({ exp: undefined }),
    await sign({ exp: 1 }), await sign({ email: 'other@example.invalid' }),
  ];
  for (const token of invalid) {
    const response = await rpc(payload, token).set('Authorization', 'Bearer fixture')
      .set('Cf-Access-Authenticated-User-Email', email);
    expect([401, 403]).toContain(response.status);
    expect(response.text).not.toContain(email);
    expect(response.text).not.toContain('get_deployment_status');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('只开放 POST /mcp 和两个只读工具', async () => {
  for (const verb of ['get', 'delete']) {
    await request(app)[verb]('/mcp').set(assertion, valid).expect(405);
  }
  await request(app).post('/health').expect(404);
  const { body } = await rpc(list).expect(200);
  const tools = body.result.tools;
  expect(tools.map(t => t.name).sort()).toEqual(['get_deployment_status', 'get_map_summary']);
  for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
  const unknown = await rpc(call('get_service_logs'));
  expect(unknown.body.error || unknown.body.result?.isError).toBeTruthy();
  const extra = await rpc(call('get_map_summary', { url: 'https://example.invalid' }));
  expect(extra.body.error || extra.body.result?.isError).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

const map = {
  scope_key: 'cecelia', manifest_version: 13,
  nodes: [{ type: 'goal' }, { type: 'goal' }], edges: [{ type: 'has' }],
};
const health = { git_sha: 'a'.repeat(40), version: '1.445.593', uptime_seconds: 123 };

it.each([
  ['get_map_summary', 'map?scope=cecelia', map, {
    scope_key: 'cecelia', manifest_version: 13, nodes_by_type: { goal: 2 }, edges_by_type: { has: 1 },
  }],
  ['get_deployment_status', 'health', health, health],
])('%s 只返回固定 Brain 地址的摘要', async (name, path, source, expected) => {
  fetch.mockResolvedValueOnce(Response.json({ ...source, hidden: 'private' }));
  const { body } = await rpc(call(name)).expect(200);
  expect(JSON.parse(body.result.content[0].text)).toEqual(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0];
  expect(String(url)).toBe('http://127.0.0.1:5221/api/brain/' + path);
  expect(options.method ?? 'GET').toBe('GET');
  expect(options.redirect).toBe('error');
  expect(options.signal).toBeInstanceOf(AbortSignal);
});

it('错误范围、上游失败和格式异常只返回脱敏的错误', async () => {
  fetch.mockResolvedValueOnce(Response.json({ ...map, scope_key: 'private' }))
    .mockResolvedValueOnce(new Response('private', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...health, git_sha: { private: true } }))
    .mockRejectedValueOnce(new Error('private'));
  for (const name of ['get_map_summary', 'get_map_summary', 'get_deployment_status', 'get_deployment_status']) {
    const result = await rpc(call(name)).expect(200);
    expect(result.body.result.isError).toBe(true);
    expect(result.text).not.toContain('private');
  }
});

it('同一身份连续请求触发限流', async () => {
  await startDirector();
  for (let i = 0; i < 20; i++) await rpc(list).expect(200);
  await rpc(list).expect(429);
});

const areaId = '882a3932-0774-498c-a603-cfd1c8bf4081';
const projectId = '3bc93cda-07b4-47cc-87fd-875b37dedbec';
const taskId = 'f183d5ff-4118-45ed-a267-92f1970750d8';
const parent = { id: projectId, area_id: areaId, name: '隔离验证', status: 'active' };
const area = { id: areaId, archived: false, name: '测试部' };
const row = { id: taskId, project_id: projectId, title: '隔离用例', status: 'queued', task_type: 'codex_dev' };
const create = { area_id: areaId, name: parent.name, confirm: 'CREATE_PROJECT' };
const activeMap = { scope_key: 'cecelia', nodes: [{ key: 'test.feature', type: 'feature' }] };
const enqueue = { project_id: projectId, title: row.title, description: '仅模拟上游', confirm: 'QUEUE_AND_EXECUTE' };

function enable(writes = false) {
  vi.stubEnv('DIRECTOR_MANAGEMENT_READS', '1');
  vi.stubEnv('DIRECTOR_AREA_ID', areaId);
  vi.stubEnv('DIRECTOR_CREATE_PROJECT', writes ? '1' : '0');
  vi.stubEnv('DIRECTOR_QUEUE_CODEX', writes ? '1' : '0');
  vi.stubEnv('DIRECTOR_CODEX_PROJECT_ID', projectId);
  vi.stubEnv('DIRECTOR_CODEX_MAP_NODE', 'test.feature');
  app = createDirectorApp({ aud, email, jwks });
}
function replies(...values) {
  for (const v of values) fetch.mockResolvedValueOnce(Response.json(v));
}
async function invoke(name, args) {
  const { body } = await rpc(call(name, args)).expect(200);
  expect(body.error).toBeUndefined();
  expect(body.result.isError).not.toBe(true);
  return JSON.parse(body.result.content[0].text);
}
it('部门读取单独启用，不开放写入，沿用 Access 鉴权', async () => {
  enable();
  await rpc(list, null).expect(401);
  const { body } = await rpc(list);
  expect(body.result.tools).toHaveLength(12);
  expect(body.result.tools.every(t => t.annotations.readOnlyHint)).toBe(true);
  replies([parent]);
  expect((await invoke('list_projects', { name: parent.name })).projects).toEqual([parent]);
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:5221/api/brain/projects?area_id=' + areaId,
    expect.objectContaining({ method: 'GET', redirect: 'error' }));
});
it('写入需独立开关和明确意图，拒绝未知字段及跨区调用', async () => {
  enable(true);
  const { body } = await rpc(list);
  expect(body.result.tools.filter(t => !t.annotations.readOnlyHint).map(t => t.name).sort())
    .toEqual(['block_task', 'create_project', 'enqueue_codex_task', 'set_task_priority',
      'submit_owner_decision', 'unblock_task']);
  for (const [name, args] of [['create_project', { ...create, area_id: taskId }],
    ['create_project', { ...create, confirm: undefined }], ['create_project', { ...create, url: 'https://example.invalid' }],
    ['enqueue_codex_task', { ...enqueue, project_id: taskId }], ['enqueue_codex_task', { ...enqueue, payload: {} }]]) {
    const r = await rpc(call(name, args));
    expect(r.body.result?.isError || !!r.body.error).toBe(true);
  }
  expect(fetch).not.toHaveBeenCalled();
});
it('新建项目后独立回读，同名重放不会再写', async () => {
  enable(true);
  replies(area, [], parent, parent, area, [parent], parent);
  expect(await invoke('create_project', create)).toMatchObject({ created: true, id: projectId });
  expect(await invoke('create_project', create)).toMatchObject({ created: false, id: projectId });
  const writes = fetch.mock.calls.filter(([, opts]) => opts.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toBe('http://127.0.0.1:5221/api/brain/projects');
  expect(JSON.parse(writes[0][1].body)).toEqual({ area_id: areaId, name: parent.name, status: 'planning', ai_tier: '知情' });
  expect(fetch.mock.calls[3][0]).toMatch(new RegExp('/projects/' + projectId + '$'));
});
it('拒绝不匹配的回读，不泄露其他部门的数据', async () => {
  enable(true);
  replies(area, [], parent, { ...parent, area_id: taskId, name: '不可外传' });
  const { body } = await rpc(call('create_project', create));
  expect(body.result.isError).toBe(true);
  expect(JSON.stringify(body)).not.toContain('不可外传');
  expect(fetch).toHaveBeenCalledTimes(4);
});
it('模拟入队后只回读，不二次派工', async () => {
  enable(true);
  replies(area, parent, activeMap, row, parent, row);
  expect(await invoke('enqueue_codex_task', enqueue)).toMatchObject({ id: taskId, status: 'queued' });
  expect(fetch.mock.calls.map(([, opt]) => opt.method)).toEqual(['GET','GET','GET','POST','GET','GET']);
  expect(fetch.mock.calls[2][0]).toBe('http://127.0.0.1:5221/api/brain/map?scope=cecelia');
  expect(JSON.parse(fetch.mock.calls[3][1].body)).toMatchObject({
    project_id: projectId, map_scope_hint: ['test.feature'], payload: { executor: 'codex', director_request: true },
  });
});
it('跨项目依赖不能入队，写入超时不自动重试', async () => {
  enable(true);
  replies(area, parent, parent, { ...row, project_id: taskId });
  const dep = await rpc(call('enqueue_codex_task', { ...enqueue, depends_on: [taskId] }));
  expect(dep.body.result.isError).toBe(true);
  expect(fetch.mock.calls.every(([, opt]) => opt.method === 'GET')).toBe(true);
  replies(area, []);
  fetch.mockRejectedValueOnce(new Error('sensitive-internal-error'));
  const r = await rpc(call('create_project', create));
  expect(r.body.result.isError).toBe(true);
  expect(JSON.stringify(r.body)).not.toContain('sensitive-internal-error');
  expect(fetch.mock.calls.filter(([, opt]) => opt.method === 'POST')).toHaveLength(1);
});

it('只打开项目写入时没有入队工具，创建开关不能单独绕过读取范围', async () => {
  enable(true);
  vi.stubEnv('DIRECTOR_QUEUE_CODEX', '0');
  app = createDirectorApp({ aud, email, jwks });
  const names = async () => (await rpc(list)).body.result.tools.map(t => t.name);
  expect(await names()).toContain('create_project');
  expect(await names()).not.toContain('enqueue_codex_task');
  vi.stubEnv('DIRECTOR_MANAGEMENT_READS', '0');
  app = createDirectorApp({ aud, email, jwks });
  expect(await names()).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('注册后的项目、任务和交接工具通过受保护入口读取，隐藏上游原始字段', async () => {
  enable();
  replies(area, [{ id: taskId, name: '主线', area_id: areaId, parent_journey_id: null }],
    parent, parent, [row], parent, { ...row, result: { summary: '已完成', log: '禁止' } },
    parent, row, { task_id: taskId, blocks: [], blocked_by: [] }, { servers: [] },
    parent, row, { success: true, actions: [] });
  const args = { project_id: projectId };
  const ref = { ...args, task_id: taskId };
  expect((await invoke('get_department', {})).id).toBe(areaId);
  expect((await invoke('list_value_streams', {})).value_streams).toHaveLength(1);
  expect((await invoke('get_project', args)).name).toBe(parent.name);
  expect((await invoke('list_tasks', args)).items[0].id).toBe(taskId);
  expect((await invoke('get_task_result', ref)).result).toEqual({ summary: '已完成' });
  expect((await invoke('get_task_dependencies', ref)).items).toEqual([]);
  expect((await invoke('get_worker_status', {})).items).toEqual([]);
  expect((await invoke('list_pending_decisions', ref)).items).toEqual([]);
  expect(fetch.mock.calls.every(([, opt]) => opt.method === 'GET')).toBe(true);
});

it('归档部门不能派工，已有同名任务只标记冲突', async () => {
  enable(true);
  replies({ ...area, archived: true });
  expect((await rpc(call('enqueue_codex_task', enqueue))).body.result.isError).toBe(true);
  expect(fetch.mock.calls.every(([, opts]) => opts.method === 'GET')).toBe(true);
  replies(area, parent, activeMap, { ...row, deduplicated: true }, parent, row);
  expect(await invoke('enqueue_codex_task', enqueue)).toMatchObject({
    id: taskId, created: false, conflict: 'existing_task',
  });
});

it.each([
  { ...activeMap, scope_key: 'other' },
  { ...activeMap, nodes: [] },
  { ...activeMap, nodes: [{ key: 'test.feature', type: 'artifact' }] },
])('拒绝不属于当前仓库活动地图的派工节点 %j', async invalid => {
  enable(true);
  replies(area, parent, invalid);
  const { body } = await rpc(call('enqueue_codex_task', enqueue));
  expect(body.result.isError).toBe(true);
  expect(fetch.mock.calls.every(([, opts]) => opts.method === 'GET')).toBe(true);
});

it('启用入队时必须指定非空节点，调用者不能自行更换节点', async () => {
  enable(true);
  const { body } = await rpc(call('enqueue_codex_task', { ...enqueue, map_scope_hint: ['other'] }));
  expect(body.result?.isError || !!body.error).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  vi.stubEnv('DIRECTOR_CODEX_MAP_NODE', ' ');
  expect(() => createDirectorApp({ aud, email, jwks })).toThrow();
});

it('只暴露真实 block/unblock 语义，不把外部 worker 冒充为已启动 Planner', async () => {
  enable(true);
  const toolNames = (await rpc(list)).body.result.tools.map(tool => tool.name);
  expect(toolNames).toContain('block_task');
  expect(toolNames).toContain('unblock_task');
  expect(toolNames).not.toContain('pause_task');
  expect(toolNames).not.toContain('resume_task');

  replies(area, parent, activeMap, row, parent, row);
  expect(await invoke('enqueue_codex_task', enqueue)).toMatchObject({
    id: taskId, status: 'queued', dispatch_requested: true, dispatcher_status: 'waiting',
    run_status: null, run_id: null,
  });
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith(`/tasks/${taskId}/dispatch`))).toBe(false);
});

it('block/unblock 逐次确认、校验归属并回读真实状态', async () => {
  enable(true);
  for (const [name, confirm] of [['block_task', 'BLOCK_TASK'], ['unblock_task', 'UNBLOCK_TASK']]) {
    expect((await rpc(call(name, { project_id: projectId, task_id: taskId, confirm: 'WRONG' }))).body.result.isError).toBe(true);
    expect((await rpc(call(name, { project_id: taskId, task_id: taskId, confirm }))).body.result.isError).toBe(true);
  }
  expect(fetch).not.toHaveBeenCalled();
  replies(parent, row, { success: true }, parent, { ...row, status: 'blocked' });
  expect(await invoke('block_task', { project_id: projectId, task_id: taskId, confirm: 'BLOCK_TASK' }))
    .toMatchObject({ status: 'blocked' });
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ reason: 'project_director' });
});

it('优先级调优要求确认、拒绝越界并通过正式 PATCH 回读', async () => {
  enable(true);
  const args = { project_id: projectId, task_id: taskId, priority: 'P0', confirm: 'SET_TASK_PRIORITY' };
  expect((await rpc(call('set_task_priority', { ...args, confirm: 'WRONG' }))).body.result.isError).toBe(true);
  expect((await rpc(call('set_task_priority', { ...args, project_id: areaId }))).body.result.isError).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  replies(parent, row, { id: taskId, priority: 'P0' }, parent, { ...row, priority: 'P0' });
  expect(await invoke('set_task_priority', args)).toEqual({ id: taskId, project_id: projectId, priority: 'P0' });
  const write = fetch.mock.calls.find(([, options]) => options.method === 'PATCH');
  expect(write[0]).toBe(`http://127.0.0.1:5221/api/brain/tasks/tasks/${taskId}`);
  expect(JSON.parse(write[1].body)).toEqual({ priority: 'P0' });
});

it('提交待决策经任务阻塞正式协议创建可审批 owner_decision，不直写 pending-actions', async () => {
  enable(true);
  const actionId = '4aa5d111-4784-45ea-a60d-462887fc5fd3';
  const deadline = '2027-01-02T03:04:05.000Z';
  const args = { project_id: projectId, task_id: taskId, question: '选择发布窗口',
    options: ['A: 今晚', 'B: 明早'], default: 'B', deadline, reversible: true,
    confirm: 'SUBMIT_OWNER_DECISION' };
  const action = { id: actionId, action_type: 'owner_decision', status: 'pending_approval',
    source: 'owner_decision_guard', signature: `owner-decision:${taskId}`,
    params: { task_id: taskId, default: 'B', reversible: true },
    context: { task_id: taskId, question: args.question, deadline } };
  const blocked = { ...row, status: 'blocked', blocked_reason: 'owner_decision', blocked_detail: {
    question: args.question, options: args.options, default: args.default, deadline,
    reversible: true, waiting_on: 'human',
  } };
  replies(parent, row, { success: true }, parent, blocked, { success: true, actions: [action] },
    parent, blocked, { success: true, actions: [action] });
  expect(await invoke('submit_owner_decision', args)).toEqual({ action_id: actionId, project_id: projectId,
    task_id: taskId, status: 'pending_approval', created: true });
  expect(await invoke('submit_owner_decision', args)).toEqual({ action_id: actionId, project_id: projectId,
    task_id: taskId, status: 'pending_approval', created: false });
  const writes = fetch.mock.calls.filter(([, options]) => options.method === 'POST');
  expect(writes).toHaveLength(1);
  const write = writes[0];
  expect(write[0]).toBe(`http://127.0.0.1:5221/api/brain/tasks/${taskId}/block`);
  expect(JSON.parse(write[1].body)).toEqual({ reason: 'owner_decision', detail: {
    question: args.question, options: args.options, default: args.default, deadline,
    reversible: true, waiting_on: 'human',
  } });
});

it('任务日志先核实归属，只返回统一脱敏后的行且不泄露路径', async () => {
  enable();
  replies(parent, row, { task_id: taskId, log_file: '/private/secret/run.log',
    logs: ['Authorization: Bearer abcdefgh', 'url=https://alice:secret@example.test/a'] });
  const result = await invoke('get_task_logs', { project_id: projectId, task_id: taskId, limit: 10 });
  expect(result.logs.join('\n')).not.toMatch(/abcdefgh|alice:secret|private\/secret/);
  expect(JSON.stringify(result)).not.toContain('log_file');
});

async function startDirector(writes = false) {
  enable(writes);
  await listenOnLoopback();
}

async function listenOnLoopback() {
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(() => server.close());
  await once(server, 'listening');
  app = server;
}

it('读取额度耗尽仍可写入，下一分钟恢复读取', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await startDirector(true);
    for (let i = 0; i < 20; i++) await rpc(list).expect(200);
    await rpc(list).expect(429);
    replies(area, [], parent, parent);
    expect(await invoke('create_project', create)).toMatchObject({ created: true });
    vi.setSystemTime(Date.now() + 60_001);
    await rpc(list).expect(200);
  } finally {
    vi.useRealTimers();
  }
});

it('写入耗尽后未知方法与未注册工具不可借用读额度', async () => {
  vi.stubEnv('DIRECTOR_READ_RPM', '120');
  await startDirector(true);
  for (let i = 0; i < 20; i++) await rpc(call('create_project')).expect(200);
  for (const payload of [call('create_project', create), call('enqueue_codex_task', enqueue),
    call('get_unknown'), call('constructor'), { method: 'other' }]) {
    await rpc(payload).expect(429);
  }
  expect(fetch).not.toHaveBeenCalled();
  await rpc(list).expect(200);
  replies([parent]);
  expect((await invoke('list_projects', { name: parent.name })).projects).toEqual([parent]);
});

it('读档提升不会放宽未认证保护', async () => {
  vi.stubEnv('DIRECTOR_READ_RPM', '400');
  await startDirector();
  for (let i = 0; i < 20; i++) await rpc(list, null).expect(401);
  await rpc(list, null).expect(429);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['401', '0', '120x', '20.5'])('读额度 %s 无效时回退至 20', async value => {
  vi.stubEnv('DIRECTOR_READ_RPM', value);
  await startDirector();
  for (let i = 0; i < 20; i++) await rpc(list).expect(200);
  await rpc(list).expect(429);
});

it.each([120, 400])('四个客户端共享每分钟 %i 次读额度，握手和列表也计数', async rpm => {
  vi.stubEnv('DIRECTOR_READ_RPM', String(rpm));
  await startDirector();
  const clients = await Promise.all([0, 1, 2, 3].map(session => sign({ session })));
  const health = { git_sha: 'a'.repeat(40), version: '1.0.0', uptime_seconds: 7 };
  fetch.mockImplementation(async () => Response.json(health));
  for (let count = 0; count < rpm; count += clients.length) {
    await Promise.all(clients.map(async (token, index) => {
      const init = { method: 'initialize', params: { protocolVersion: '2025-03-26',
        capabilities: {}, clientInfo: { name: 'client' + index, version: '1' } } };
      const payload = count === 0 ? init : count === 4 ? list : call('get_deployment_status');
      const { body } = await rpc(payload, token).expect(200);
      if (count === 0) expect(body.result.serverInfo.name).toBe('cecelia-director');
      else if (count === 4) expect(body.result.tools.length).toBeGreaterThan(0);
      else expect(JSON.parse(body.result.content[0].text)).toEqual(health);
    }));
  }
  await rpc(call('get_deployment_status')).expect(429);
  expect(fetch).toHaveBeenCalledTimes(rpm - 8);
}, 15_000);

it('四个慢读占满并发时保护 Brain，完成后恢复', async () => {
  vi.stubEnv('DIRECTOR_READ_RPM', '400');
  await startDirector();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const health = { git_sha: 'a'.repeat(40), version: '1.0.0', uptime_seconds: 7 };
  fetch.mockImplementation(async () => {
    await pending;
    return Response.json(health);
  });
  const read = () => invoke('get_deployment_status', {});
  const active = Promise.all(Array.from({ length: 4 }, read));
  try {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    await Promise.all(Array.from({ length: 8 }, () =>
      rpc(call('get_deployment_status')).timeout(1500).expect(429)));
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    release();
    await active;
  }
  expect(await read()).toEqual(health);
});

it('混合批量不会执行其中的写入，坏 JSON 同样计入保守额度', async () => {
  vi.stubEnv('DIRECTOR_READ_RPM', '120');
  await startDirector(true);
  const batch = [list, call('create_project', create)].map((item, id) => ({ jsonrpc: '2.0', id, ...item }));
  await request(app).post('/mcp').set(assertion, valid)
    .set('Accept', 'application/json, text/event-stream').send(batch).expect(400);
  for (let i = 0; i < 19; i++) {
    await request(app).post('/mcp').set(assertion, valid).type('json').send('{').expect(400);
  }
  await rpc(call('create_project', create)).expect(429);
  await rpc(list).expect(200);
  expect(fetch).not.toHaveBeenCalled();
});

it('六个客户端短时重叠时都能读取，最多四个同时访问后端', async () => {
  vi.stubEnv('DIRECTOR_READ_RPM', '240');
  await startDirector();
  let active = 0;
  let peak = 0;
  const clients = await Promise.all(Array.from({ length: 6 }, (_, session) => sign({ session })));
  fetch.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    return Response.json({ scope_key: 'cecelia', manifest_version: 7, nodes: [], edges: [] });
  });
  await Promise.all(clients.map(async token => {
    const { body } = await rpc(call('get_map_summary'), token).expect(200);
    expect(JSON.parse(body.result.content[0].text).manifest_version).toBe(7);
  }));
  expect(peak).toBeLessThanOrEqual(4);
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('失败配额耗尽后不再验签，新窗口恢复', async () => {
  const resolveKey = vi.fn(jwks);
  const denied = await sign({ email: 'another@example.invalid' });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    app = createDirectorApp({ aud, email, jwks: resolveKey });
    await listenOnLoopback();
    for (let i = 0; i < 20; i++) {
      await rpc(list).expect(200);
      await rpc(list, denied).expect(403);
    }
    expect(resolveKey).toHaveBeenCalledTimes(40);
    await rpc(list, denied).expect(429);
    expect(resolveKey).toHaveBeenCalledTimes(40);
    vi.setSystemTime(Date.now() + 60_001);
    await rpc(list).expect(200);
    expect(resolveKey).toHaveBeenCalledTimes(41);
  } finally {
    vi.useRealTimers();
  }
});

it('仅在授权项目实际取得合并与现役版本后留下可比对的投递编号', async () => {
  enable();
  const director_sha = 'b'.repeat(40);
  app = createDirectorApp({ aud, email, jwks, directorSha: director_sha });
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const ref = { project_id: projectId, task_id: taskId };
  const candidate = { schema_version: 1, stage: 'candidate', task_id: taskId,
    actor: 'owner', repo: 'perfectuser21/cecelia', pr_number: 7424, pr_state: 'OPEN',
    pr_url: 'https://github.com/perfectuser21/cecelia/pull/7424', merged: false,
    head_sha: 'a'.repeat(40), facts: ['不要记录原文'] };
  replies({ ...parent, area_id: taskId }, parent, row, parent, { ...row, result: { ship_candidate: candidate } });
  await rpc(call('get_task_result', ref), null).expect(401);
  expect((await rpc(call('get_task_result', ref))).body.result.isError).toBe(true);
  expect((await invoke('get_task_result', ref)).receipt_id).toBeUndefined();
  expect((await invoke('get_task_result', ref)).receipt_id).toBeUndefined();
  const merge = { head_sha: candidate.head_sha, pr_number: candidate.pr_number, merge_sha: director_sha };
  replies(parent, { ...row, director_merge: merge, result: { ship_candidate: candidate } });
  const answer = await invoke('get_task_result', ref);
  expect(answer.delivery).toEqual({ ...merge, director_sha });
  const events = output.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('director.delivery '));
  expect(events).toHaveLength(1);
  expect(answer.receipt_id).toMatch(/^[a-f0-9-]{36}$/);
  expect(JSON.parse(events[0].slice('director.delivery '.length))).toEqual({
    ...ref, ...merge, director_sha, receipt_id: answer.receipt_id,
    delivered_at: expect.any(String),
  });
});
