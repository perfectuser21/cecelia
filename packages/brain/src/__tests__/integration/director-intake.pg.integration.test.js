import { assertDispatchRoutingReceipt } from '../../lib/dispatch-receipt-authority.js';
import { directorRequestOptions } from '../../workflow-foundation/director.js';
import { verifyMachineAuthority } from './director-machine-cases.js';
import { reservedRequestId, verifyF1Dispatch } from './director-f1-cases.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { managementTools, registerManagement } from '../../../../mcp-readonly/src/director-management.js';
import defaultPool from '../../db.js';
import projects from '../../routes/task-projects.js';
import { registerTaskReadRoutes } from '../../routes/task-read-routes.js';
import { registerTaskDependencyRoutes } from '../../routes/task-dependencies.js';
import { createDirectorCatalogRouter, createWorkflowFoundationRouter } from '../../routes/workflow-foundation.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';
import { directory } from '../../execution-directory/directory.js';
import { claimDispatchCandidate } from '../../lib/project-dispatch.js';
import { foundationHttpFixture } from '../fixtures/workflow-foundation-http.js';
import { createIntakeRepositoryFixture } from '../fixtures/task-intake-db.js';

const tick = vi.hoisted(() => vi.fn());
vi.mock('../../tick-loop.js', () => ({ runTickSafe: tick }));

vi.hoisted(() => {
  const target = new URL(process.env.TEST_DB_URL);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) ||
      !['localhost', '127.0.0.1'].includes(target.hostname) ||
      target.pathname !== '/cecelia_scratch' || target.search || target.hash) {
    throw Error('director_fixture_requires_local_scratch');
  }
  vi.stubEnv('DB_NAME', 'cecelia_scratch');
  vi.stubEnv('DB_HOST', target.hostname);
  vi.stubEnv('DB_PORT', target.port || '5432');
  vi.stubEnv('DB_USER', decodeURIComponent(target.username));
  vi.stubEnv('DB_PASSWORD', decodeURIComponent(target.password));
});
afterAll(() => vi.unstubAllEnvs());

let fixture, server, client, mcp, repository, grant, request;
const area_id = randomUUID(), project_id = randomUUID(), otherProject = randomUUID();
const submit = 'submit_project_goal';
const catalog = 'list_project_workflows';

function configure(overrides = {}) {
  fixture.env.DIRECTOR_PROJECT_ROUTES = JSON.stringify([{ ...grant, ...overrides }]);
}

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args });
  expect(response.isError, response.content[0].text).not.toBe(true);
  return JSON.parse(response.content[0].text);
}

async function connectDirector() {
  const { pool: isolatedPool, env } = fixture;
  vi.spyOn(defaultPool, 'query').mockImplementation(isolatedPool.query.bind(isolatedPool));
  const app = express();
  app.use('/api/brain/projects', projects);
  const tasks = express.Router();
  registerTaskReadRoutes(tasks, isolatedPool);
  registerTaskDependencyRoutes(tasks, { pool: isolatedPool });
  app.use('/api/brain/tasks', tasks);
  const options = { pool: isolatedPool, services: { env } };
  app.use('/api/brain/workflow-foundation', createDirectorCatalogRouter(options));
  app.use('/api/brain/workflow-foundation', createWorkflowFoundationRouter(options));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const http = globalThis.fetch;
  const { brain_url } = JSON.parse(readFileSync(join(fixture.root, 'worker.json'), 'utf8'));
  vi.stubGlobal('fetch', (url, init) => {
    const target = new URL(url);
    if (target.origin === brain_url) return http(target, init);
    if (target.origin !== 'http://127.0.0.1:5221') throw Error('非 Director 测试请求');
    target.port = String(server.address().port);
    return http(target, init);
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  mcp = new McpServer({ name: 'director', version: '1' });
  registerManagement(mcp, managementTools({
    DIRECTOR_MANAGEMENT_READS: '1', DIRECTOR_AREA_ID: area_id, DIRECTOR_INTAKE_WRITE: '1',
    CECELIA_INTERNAL_TOKEN: env.CECELIA_INTERNAL_TOKEN,
  }));
  client = new Client({ name: 'director-test', version: '1' });
  await mcp.connect(b);
  await client.connect(a);
}

async function executeDispatchedTask(task_id) {
  const worktree = await mkdtemp(join(tmpdir(), `director-dispatch-${task_id}-`));
  const marker = join(worktree, 'execution.json');
  const script = `const fs=require('node:fs');const marker=process.argv[1];const task_id=process.argv[2];
    const started=Date.now();setTimeout(()=>fs.writeFileSync(marker,JSON.stringify({task_id,started,ended:Date.now()})),150);`;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, marker, task_id], { cwd: worktree, stdio: 'ignore' });
      child.once('error', reject);
      child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`fixture exited ${code ?? signal}`)));
    });
    return JSON.parse(await readFile(marker, 'utf8'));
  } finally {
    await rm(worktree, { recursive: true, force: true });
  }
}

async function enableManagedCodingDispatch(pool) {
  const machine = randomUUID(), version = randomUUID();
  await pool.query(`CREATE TABLE IF NOT EXISTS system_registry
    (id uuid PRIMARY KEY,name text,metadata jsonb,status text);
    CREATE TABLE IF NOT EXISTS execution_nodes
    (machine_registry_id uuid PRIMARY KEY,canonical_id text,current_version_id uuid);
    CREATE TABLE IF NOT EXISTS execution_node_versions
    (id uuid PRIMARY KEY,state text,endpoints jsonb);
    CREATE TABLE IF NOT EXISTS execution_grants
    (id uuid PRIMARY KEY,node_version_id uuid,surface text,provider text,account_id text,repo_scope text[],
      profile_id text,state text,expires_at timestamptz,evidence_task_id uuid)`);
  await pool.query("INSERT INTO system_registry(id,type,name,metadata,status) VALUES($1,'machine','M4','{}','active')", [machine]);
  await pool.query("INSERT INTO execution_nodes VALUES($1,'us-mac-m4',$2)", [machine, version]);
  await pool.query("INSERT INTO execution_node_versions VALUES($1,'active',$2)", [version, { worker: 'http://localhost:5231/' }]);
  await pool.query(`INSERT INTO execution_grants(id,node_version_id,surface,provider,account_id,repo_scope,profile_id,state)
    VALUES($1,$2,'harness','codex','team6',$3,'managed-coding','active')`,
  [randomUUID(), version, ['perfectuser21/cecelia']]);
  await directory.refresh({ pool });
}

beforeEach(async () => {
  tick.mockClear();
  fixture = await foundationHttpFixture();
  const { registration, release } = await fixture.publish({ environment: 'production' });
  const { pool, cap } = fixture;
  await pool.query('CREATE TABLE IF NOT EXISTS harness_gap_dependencies (source_task_id uuid, status text)');
  await pool.query('ALTER TABLE task_dependencies ADD COLUMN IF NOT EXISTS gap_id uuid');
  await pool.query('ALTER TABLE areas ADD COLUMN IF NOT EXISTS parent_area_id uuid, ADD COLUMN IF NOT EXISTS archived boolean DEFAULT false');
  await pool.query("INSERT INTO areas(id,name) VALUES($1,'隔离部门')", [area_id]);
  await pool.query("INSERT INTO projects(id,name,area_id) VALUES($1,'项目甲',$3),($2,'项目乙',$3)", [project_id, otherProject, area_id]);
  await pool.query('UPDATE value_streams SET area_id=$1 WHERE id=(SELECT parent_journey_id FROM capabilities WHERE id=$2)', [area_id, cap]);
  const { workflow_id } = registration;
  grant = {
    area_id, project_id, expires_at: new Date(Date.now() + 3600000).toISOString(),
    workflows: [{ workflow_id, release_id: release.id, goal_field: 'label' }],
  };
  request = {
    project_id, request_id: randomUUID(), workflow_id, kind: 'workflow', title: '验证本地结果',
    goal: '只做隔离计算', confirm: 'QUEUE_AND_EXECUTE',
  };
  fixture.env.DIRECTOR_INTAKE_WRITE = '1';
  configure();
  await connectDirector();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await client?.close();
  await mcp?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  repository?.close();
  await fixture?.close();
  fixture = server = client = mcp = repository = null;
});

it('目录以有效部门过滤后分页，反映登记、定义和准入变化', async () => {
  const { pool, cap } = fixture;
  const unversioned = randomUUID();
  await pool.query("INSERT INTO workflows(id,capability_id,key,name,channel) VALUES($1,$2,'no_version','未定义','api')", [unversioned, cap]);
  const first = await call(catalog, { project_id, limit: 1 });
  expect(first.next_offset).toBe(1);
  const last = await call(catalog, { project_id, limit: 1, offset: first.next_offset });
  expect(last.next_offset).toBeNull();
  const rows = [...first.workflows, ...last.workflows];
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({
    id: request.workflow_id, category: 'internal', admitted: true, allowed: true,
    current_definition_id: expect.any(String),
  }));
  expect(rows).toContainEqual(expect.objectContaining({
    id: unversioned, admitted: false, allowed: false, current_definition_id: null,
  }));
  expect(JSON.stringify(rows)).not.toMatch(/machine_id|release_id|profile_ref|fixture-host/);
  await pool.query("UPDATE workflows SET status='paused' WHERE id=$1", [request.workflow_id]);
  expect((await call(catalog, { project_id })).workflows).toContainEqual(expect.objectContaining({
    id: request.workflow_id, admitted: false, allowed: false, reason: 'workflow_paused',
  }));
  expect((await call('get_project', { project_id })).name).toBe('项目甲');
});

it('拒绝暂停、授权过期、越权目标和外部字段，账本不新增任务', async () => {
  const { pool, cap } = fixture;
  const body = { ...request };
  delete body.confirm;
  const endpoint = '/workflow-foundation/director/requests';
  expect((await fixture.request(endpoint, { ...body, area_id }, { auth: false })).status).toBe(401);
  for (const extra of [{ payload: {} }, { task_type: 'codex_dev' }, { device_id: 'a' }, { script: 'x' }]) {
    expect((await fixture.request(endpoint, { ...body, area_id, ...extra })).status).toBe(400);
  }
  await pool.query("UPDATE workflows SET status='paused' WHERE id=$1", [request.workflow_id]);
  expect(await call(submit, request)).toMatchObject({ outcome: 'unavailable', reason: 'workflow_paused' });
  await pool.query("UPDATE workflows SET status='active' WHERE id=$1", [request.workflow_id]);
  delete fixture.env.DIRECTOR_INTAKE_WRITE;
  expect(await call(submit, request)).toMatchObject({ outcome: 'unavailable', reason: 'write_disabled' });
  fixture.env.DIRECTOR_INTAKE_WRITE = '1';
  configure({ expires_at: '2020-01-01T00:00:00Z' });
  expect(await call(submit, request)).toMatchObject({ outcome: 'unavailable', reason: 'grant_expired' });
  configure();
  await pool.query("UPDATE projects SET status='paused' WHERE id=$1", [project_id]);
  expect(await call(submit, request)).toMatchObject({ outcome: 'unavailable', reason: 'project_inactive' });
  await pool.query("UPDATE projects SET status='active' WHERE id=$1", [project_id]);
  const outside = randomUUID();
  await pool.query("INSERT INTO areas(id,name) VALUES($1,'隔离外部')", [outside]);
  await pool.query('UPDATE capabilities SET area_id=$1 WHERE id=$2', [outside, cap]);
  expect((await call(catalog, { project_id })).workflows).toEqual([]);
  expect(await call(submit, request)).toMatchObject({ outcome: 'unavailable', reason: 'not_authorized' });
  expect((await pool.query('SELECT id FROM tasks WHERE project_id=$1', [project_id])).rows).toEqual([]);
});

it('只有指定了现役入口的规划目标才入队，发布变更后目录和请求同时拒绝旧绑定', async () => {
  const plan = { ...request, kind: 'planning' };
  delete plan.workflow_id;
  expect(await call(submit, plan)).toMatchObject({ outcome: 'unavailable', reason: 'planning_unavailable' });
  configure({ planning_workflow_id: request.workflow_id });
  const queued = await call(submit, plan);
  expect(queued).toMatchObject({ outcome: 'queued' });
  expect(tick).not.toHaveBeenCalled();
  const { rows: [task] } = await fixture.pool.query('SELECT * FROM tasks WHERE id=$1', [queued.task_id]);
  expect(task).toMatchObject({ task_type: 'workflow_dispatch', project_id, payload: { workflow_input: { label: request.goal } } });
  expect(task.payload).not.toHaveProperty('director_request');
  await fixture.publish({ environment: 'production' });
  expect((await call(catalog, { project_id })).workflows).toContainEqual(expect.objectContaining({
    id: request.workflow_id, allowed: false, admitted: false, reason: 'release_unavailable',
  }));
  expect(await call(submit, { ...request, request_id: randomUUID(), title: '新版发布' }))
    .toMatchObject({ outcome: 'unavailable', reason: 'release_unavailable' });
});

it('入队后响应丢失不重发，按项目找回原任务并安全显示阻塞原因', async () => {
  const send = globalThis.fetch;
  let posts = 0;
  vi.stubGlobal('fetch', async (url, init) => {
    const response = await send(url, init);
    if (init.method === 'POST') {
      posts++;
      await response.arrayBuffer();
      throw new DOMException('模拟已入队后响应丢失', 'TimeoutError');
    }
    return response;
  });
  const uncertain = await client.callTool({ name: submit, arguments: request });
  expect(uncertain.isError).toBe(true);
  expect(posts).toBe(1);
  const find = project_id => call('find_project_request', { project_id, request_id: request.request_id });
  const { task_id } = await find(project_id);
  expect(task_id).toBeTruthy();
  expect(await find(otherProject)).toEqual({ task_id: null });
  const changed = await fixture.pool.query(`UPDATE tasks SET status='blocked', blocked_reason='dependency_failed',
    error_message='private-message', blocked_detail='{"note":"private-detail"}' WHERE id=$1 AND project_id=$2`, [task_id, project_id]);
  expect(changed.rowCount).toBe(1);
  const result = await call('get_task_result', { project_id, task_id });
  expect(result.task).toMatchObject({ phase: 'blocked', reason: 'dependency_failed' });
  expect(JSON.stringify(result)).not.toContain('private-');
  expect(posts).toBe(1);
});

it('同一请求并发提交只入队一次，按请求找回任务，独立检查和原账本证据可读', async () => {
  const { pool } = fixture;
  const pair = await Promise.all([call(submit, request), call(submit, request)]);
  expect(pair.map(row => row.outcome).sort()).toEqual(['duplicate', 'queued']);
  expect(tick).not.toHaveBeenCalled();
  const { task_id } = pair[0];
  expect(pair[1].task_id).toBe(task_id);
  expect(await call('find_project_request', { project_id, request_id: request.request_id })).toMatchObject({ task_id });
  expect(await call(submit, { ...request, goal: '改写' })).toMatchObject({ outcome: 'unavailable', reason: 'request_conflict' });
  const rows = (await pool.query('SELECT * FROM tasks WHERE project_id=$1', [project_id])).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: task_id, status: 'queued', task_type: 'workflow_dispatch', area_id,
    payload: { director_request_id: request.request_id, workflow_input: { label: request.goal },
      workflow_definition: { release_id: grant.workflows[0].release_id } },
  });
  const args = { project_id, task_id };
  expect(await call('get_task_result', args)).toMatchObject({
    task: { status: 'queued', phase: 'queued' }, result: { missing: expect.arrayContaining(['foundation_reconciliation', 'handoff']) },
  });
  expect((await client.callTool({ name: 'get_task_result', arguments: { project_id: otherProject, task_id } })).isError).toBe(true);
  const execution = await fixture.worker(task_id).done;
  expect(execution.code).toBe(0);
  const run = (await pool.query('SELECT run_id,status FROM task_runs WHERE task_id=$1', [task_id])).rows;
  expect(run).toEqual([{ run_id: expect.any(String), status: 'success' }]);
  const product = JSON.parse(readFileSync(join(fixture.stateRoot, run[0].run_id, 'bundle', 'double.json'), 'utf8'));
  expect(product.result.outputs.answer).toBe(42);
  const completed = await call('get_task_result', args);
  expect(completed).toMatchObject({
    task: { status: 'completed' },
    result: { missing: [], handoff: { task_id, verdict: 'PASS' },
      foundation_reconciliation: { status: 'completed', run_id: run[0].run_id, result_sha256: expect.any(String) } },
  });
  expect(JSON.stringify(completed)).not.toMatch(/workflow_input|profile_ref|fixture-host|只做隔离计算|ship_candidate/);
}, 90000);

it('无规划或无权时不派编码，授权编程沿原地图入队且依赖受项目约束', async () => {
  const { pool } = fixture;
  const base = { project_id, title: '隔离开发', goal: '验证开发路由', confirm: request.confirm };
  const send = (kind, extra = {}) => call(submit, { ...base, kind, request_id: randomUUID(), ...extra });
  expect(await send('planning')).toMatchObject({ reason: 'planning_unavailable' });
  expect(await send('coding')).toMatchObject({ outcome: 'unavailable' });
  expect((await pool.query('SELECT id FROM tasks WHERE project_id=$1', [project_id])).rows).toEqual([]);
  repository = createIntakeRepositoryFixture();
  await fixture.map(repository.head, fixture.capabilities, 'cecelia', 'cecelia', 'perfectuser21/cecelia');
  await pool.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES('cecelia','cecelia','repository-v1',$1)
    ON CONFLICT(scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`,
  [{ path: repository.path, aliases: ['perfectuser21/cecelia'], source_repo: 'perfectuser21/cecelia' }]);
  configure({ coding: { map_node: 'F1' } });
  const local = randomUUID(), foreign = randomUUID();
  await pool.query(`INSERT INTO tasks(id, title, status, task_type, area_id, project_id) VALUES
    ($1,'前置','completed','research',$3,$4),($2,'其他项目','completed','research',$3,$5)`,
  [local, foreign, area_id, project_id, otherProject]);
  expect(await send('coding', { depends_on: [foreign] })).toMatchObject({ reason: 'dependency_denied' });
  expect(tick).not.toHaveBeenCalled();
  fixture.env.DIRECTOR_CODING_REASONING_BY_TYPE = JSON.stringify({ general: 'xhigh' });
  const input = { request_id: randomUUID(), depends_on: [local], model: 'gpt-6.1-terra', reasoning_effort: 'high' };
  const created = await send('coding', input);
  expect(created).toMatchObject({ outcome: 'queued' });
  const row = (await pool.query('SELECT * FROM tasks WHERE id=$1', [created.task_id])).rows[0];
  expect(row).toMatchObject({ project_id, area_id, task_type: 'codex_dev', status: 'queued',
    payload: { map_scope: ['F1'], base_sha: repository.head, depends_on: [local], model: 'gpt-6.1-terra', reasoning_effort: 'high' } });
  const receipt = (await pool.query('SELECT * FROM work_routing_receipts WHERE id=$1', [row.payload.routing_receipt_id])).rows[0];
  expect(assertDispatchRoutingReceipt(row, receipt)).toBe(true);
  expect(receipt.evidence.director_model_selection).toEqual({ model: 'gpt-6.1-terra', reasoning_effort: 'high', coding_task_type: 'general' });
  expect(() => assertDispatchRoutingReceipt({ ...row, payload: { ...row.payload, reasoning_effort: 'xhigh' } }, receipt)).toThrow('route_violation');
  expect(directorRequestOptions(row.payload)).toEqual({ model: 'gpt-6.1-terra', reasoning_effort: 'high' });
  expect(directorRequestOptions({ ...row.payload, reasoning_effort: 'medium' })).toBeNull();
  expect(tick.mock.calls).toEqual([['dispatch-wake']]);
  expect(await send('coding', input)).toMatchObject({ outcome: 'duplicate', task_id: created.task_id });
  expect(tick).toHaveBeenCalledTimes(1);
  expect(await send('coding', { ...input, reasoning_effort: 'xhigh' })).toMatchObject({ outcome: 'unavailable', reason: 'request_conflict' });
  const deps = await call('get_task_dependencies', { project_id, task_id: created.task_id });
  expect(deps.items).toContainEqual(expect.objectContaining({ id: local, direction: 'blocked_by' }));
  fixture.env.DIRECTOR_CODING_REASONING_BY_TYPE = JSON.stringify({ feature: 'medium', review: 'xhigh' });
  const separate = await send('coding', { request_id: reservedRequestId, title: '其他项目复用请求号', coding_task_type: 'review' });
  expect(separate).toMatchObject({ outcome: 'queued' });
  const { rows: [other] } = await pool.query('SELECT payload FROM tasks WHERE id=$1', [separate.task_id]);
  expect(other.payload.director_coding_scope.status).toBe('serial');
  expect(other.payload).toMatchObject({ model: 'gpt-6.1-terra', reasoning_effort: 'xhigh', coding_task_type: 'review' });
  const selectionReceipt = (await pool.query('SELECT * FROM work_routing_receipts WHERE id=$1', [other.payload.routing_receipt_id])).rows[0];
  expect(selectionReceipt.evidence.director_model_selection.reasoning_effort).toBe('xhigh');
  const { director_request_options: omittedOptions, ...tampered } = other.payload;
  expect(omittedOptions).toEqual({ coding_task_type: 'review' });
  expect(() => assertDispatchRoutingReceipt({ ...row, id: separate.task_id, payload: { ...tampered, reasoning_effort: 'medium' } }, selectionReceipt)).toThrow('route_violation');
  expect(tick).toHaveBeenCalledTimes(2);
  await pool.query(`CREATE TABLE allowed_titles (title text PRIMARY KEY);
    ALTER TABLE tasks ADD FOREIGN KEY (title) REFERENCES allowed_titles(title)
    DEFERRABLE INITIALLY DEFERRED NOT VALID`);
  const args = { ...base, kind: 'coding', request_id: randomUUID(), title: '提交时回滚' };
  expect((await client.callTool({ name: submit, arguments: args })).isError).toBe(true);
  expect((await pool.query('SELECT id FROM tasks WHERE title=$1', [args.title])).rowCount).toBe(0);
  expect(tick).toHaveBeenCalledTimes(2);
});

it('真实 Director 编码入口只冻结服务器绑定的现役精确写集，缺口回退旧范围', async () => {
  const { pool } = fixture;
  repository = createIntakeRepositoryFixture();
  await fixture.map(repository.head, fixture.capabilities, 'cecelia', 'cecelia', 'perfectuser21/cecelia');
  await pool.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES('cecelia','cecelia','repository-v1',$1)
    ON CONFLICT(scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`,
  [{ path: repository.path, aliases: ['perfectuser21/cecelia'], source_repo: 'perfectuser21/cecelia' }]);
  const run = (await pool.query("SELECT id FROM map_projection_runs WHERE scope_key='cecelia' AND status='active'")).rows[0].id;
  const addScope = (key, exact_paths, path_prefixes = []) => pool.query(`INSERT INTO map_projection_nodes
    (run_id,node_id,node_type,node_key,name,attributes) VALUES($1,$2,'capability',$3,$3,$4)`,
  [run, randomUUID().replaceAll('-', '').repeat(2), key, { exact_paths, path_prefixes }]);
  await addScope('director_alpha', ['packages/brain/src/alpha.js']);
  await addScope('director_beta', ['packages/brain/src/beta.js']);
  await addScope('director_prefix', ['packages/brain/src/prefix.js'], ['packages/brain/src/']);
  await addScope('director_overlap', ['packages/brain/src/alpha.js']);

  const alpha = randomUUID(), beta = randomUUID(), prefix = randomUUID(), overlap = randomUUID();
  const coding = { map_node: 'F1', request_map_nodes: {
    [alpha]: 'director_alpha', [beta]: 'director_beta', [prefix]: 'director_prefix',
  } };
  configure({ coding });
  await enableManagedCodingDispatch(pool);
  const send = (request_id, title, extra = {}) => call(submit, {
    project_id, kind: 'coding', request_id, title, goal: '验证服务器授权范围', confirm: request.confirm, ...extra,
  });
  const first = await send(alpha, '隔离写集甲');
  const second = await send(beta, '隔离写集乙');
  expect([first, second]).toEqual([
    expect.objectContaining({ outcome: 'queued' }), expect.objectContaining({ outcome: 'queued' }),
  ]);
  const rows = (await pool.query(`SELECT t.id,t.payload,r.map_scope,r.evidence FROM tasks t
    JOIN work_routing_receipts r ON r.task_id=t.id WHERE t.id=ANY($1::uuid[])
    ORDER BY array_position($1::uuid[],t.id)`,
  [[first.task_id, second.task_id]])).rows;
  expect(rows.map(row => row.map_scope)).toEqual([['director_alpha'], ['director_beta']]);
  expect(rows.map(row => row.payload.director_coding_scope)).toEqual([
    expect.objectContaining({ status: 'frozen', request_id: alpha, map_node: 'director_alpha',
      exact_paths: ['packages/brain/src/alpha.js'], digest: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    expect.objectContaining({ status: 'frozen', request_id: beta, map_node: 'director_beta',
      exact_paths: ['packages/brain/src/beta.js'], digest: expect.stringMatching(/^[a-f0-9]{64}$/) }),
  ]);
  expect(rows.map(row => row.evidence.director_coding_scope)).toEqual(rows.map(row => row.payload.director_coding_scope));

  const dispatched = [];
  for (let index = 0; index < 2; index++) {
    const task = await selectNextDispatchableTask(null, dispatched);
    expect([first.task_id, second.task_id]).toContain(task?.id);
    dispatched.push(task.id);
    const claimed = await claimDispatchCandidate(pool, task, `director-intake-test-${index}`);
    expect(claimed.rows).toEqual([expect.objectContaining({ id: task.id })]);
  }
  const executed = await Promise.all(dispatched.map(executeDispatchedTask));
  const overlap_ms = Math.min(...executed.map(row => row.ended)) - Math.max(...executed.map(row => row.started));
  expect(new Set(executed.map(row => row.task_id))).toEqual(new Set([first.task_id, second.task_id]));
  expect(overlap_ms).toBeGreaterThan(40);
  await pool.query("UPDATE tasks SET status='completed' WHERE id=ANY($1::uuid[])", [[first.task_id, second.task_id]]);
  console.log('director dispatch overlap evidence', JSON.stringify({ tasks: executed, overlap_ms }));

  const peerDrift = randomUUID(), currentShared = randomUUID();
  await addScope('director_peer_drift', ['packages/brain/src/shared.js']);
  configure({ coding: { ...coding, request_map_nodes: {
    ...coding.request_map_nodes, [peerDrift]: 'director_peer_drift',
  } } });
  const driftPeer = await send(peerDrift, '在途冻结写集漂移');
  const peerTask = await selectNextDispatchableTask(null);
  expect(peerTask?.id).toBe(driftPeer.task_id);
  expect((await claimDispatchCandidate(pool, peerTask, 'director-peer-drift-test')).rows)
    .toEqual([expect.objectContaining({ id: driftPeer.task_id })]);
  await pool.query("UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_key=$2",
    [run, 'director_peer_drift', { exact_paths: ['packages/brain/src/moved.js'], path_prefixes: [] }]);
  await addScope('director_current_shared', ['packages/brain/src/shared.js']);
  configure({ coding: { ...coding, request_map_nodes: {
    ...coding.request_map_nodes, [peerDrift]: 'director_peer_drift', [currentShared]: 'director_current_shared',
  } } });
  const sharedCandidate = await send(currentShared, '当前写集命中在途冻结范围');
  expect(sharedCandidate).toMatchObject({ outcome: 'queued' });
  expect(await selectNextDispatchableTask(null)).toBeNull();
  await pool.query("UPDATE tasks SET status='completed' WHERE id=ANY($1::uuid[])",
    [[driftPeer.task_id, sharedCandidate.task_id]]);

  for (const removed of [false, true]) {
    const driftRequest = randomUUID();
    const node = `director_drift_${removed ? 'removed' : 'changed'}`;
    await addScope(node, [`packages/brain/src/${node}.js`]);
    configure({ coding: { ...coding, request_map_nodes: { ...coding.request_map_nodes, [driftRequest]: node } } });
    const drifted = await send(driftRequest, removed ? '冻结节点撤销' : '冻结写集漂移');
    if (removed) {
      await pool.query('DELETE FROM map_projection_nodes WHERE run_id=$1 AND node_key=$2', [run, node]);
    } else {
      await pool.query("UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_key=$2",
        [run, node, { exact_paths: ['packages/brain/src/changed-after-freeze.js'], path_prefixes: [] }]);
    }
    expect(await selectNextDispatchableTask(null)).toBeNull();
    await pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [drifted.task_id]);
  }

  const revokedDispatch = randomUUID();
  await addScope('director_revoked_dispatch', ['packages/brain/src/revoked.js']);
  configure({ coding: { ...coding, request_map_nodes: {
    ...coding.request_map_nodes, [revokedDispatch]: 'director_revoked_dispatch',
  } } });
  const revokedCandidate = await send(revokedDispatch, '执行授权撤销');
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE profile_id='managed-coding'");
  expect(await selectNextDispatchableTask(null)).toBeNull();
  await pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [revokedCandidate.task_id]);

  const sharedA = randomUUID(), sharedB = randomUUID();
  configure({ coding: { ...coding, request_map_nodes: {
    ...coding.request_map_nodes, [sharedA]: 'director_alpha', [sharedB]: 'director_alpha',
  } } });
  for (const [request_id, title] of [[sharedA, '同范围甲'], [sharedB, '同范围乙']]) {
    const queued = await send(request_id, title);
    const payload = (await pool.query('SELECT payload FROM tasks WHERE id=$1', [queued.task_id])).rows[0].payload;
    expect(payload).toMatchObject({ map_scope: ['F1'],
      director_coding_scope: { status: 'serial', gap: 'request_map_node_shared' } });
  }

  configure({ coding: { ...coding, request_map_nodes: { ...coding.request_map_nodes, [overlap]: 'director_overlap' } } });

  for (const [request_id, title, gap] of [
    [randomUUID(), '没有需求绑定', 'request_binding_missing'],
    [prefix, '目录级范围', 'path_prefixes_not_allowed'],
    [overlap, '重叠精确范围', 'exact_paths_overlap'],
  ]) {
    const queued = await send(request_id, title);
    expect(queued).toMatchObject({ outcome: 'queued' });
    const row = (await pool.query('SELECT payload FROM tasks WHERE id=$1', [queued.task_id])).rows[0];
    expect(row.payload).toMatchObject({ map_scope: ['F1'], director_coding_scope: { status: 'serial', gap } });
  }
  const revokedId = randomUUID();
  configure({ coding: { ...coding, request_map_nodes: { [revokedId]: 'director_beta' } } });
  await pool.query("DELETE FROM map_projection_nodes WHERE run_id=$1 AND node_key='director_beta'", [run]);
  const revoked = await send(revokedId, '授权节点已撤销');
  expect((await pool.query('SELECT payload FROM tasks WHERE id=$1', [revoked.task_id])).rows[0].payload)
    .toMatchObject({ map_scope: ['F1'], director_coding_scope: { status: 'serial', gap: 'map_node_missing' } });

  const forged = await client.callTool({ name: submit, arguments: {
    project_id, kind: 'coding', request_id: randomUUID(), title: '客户端伪造范围', goal: '伪造',
    confirm: request.confirm, map_scope_hint: ['director_alpha'],
  } });
  expect(forged.isError).toBe(true);
});
it('正式入口仅为授权 F1 新单冻结独立机器验收资格', () => verifyMachineAuthority(fixture));
it('正式入口冻结两份 F1 回执，选取与原子认领均重验当前授权和在途任务', async () => {
  repository = createIntakeRepositoryFixture();
  await verifyF1Dispatch(fixture, repository, enableManagedCodingDispatch);
});
