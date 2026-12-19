import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { assertAudioPlanControllerFieldsRejected } from '../fixtures/audio-source-plan-controller-cases.js';
import { assertAudioPlanLeaseLifecycle, assertAudioPlanStatusWritesRejected } from '../fixtures/audio-source-plan-lease-cases.js';
vi.mock('../../db.js', () => ({ default: {
  query: (...args) => pool.query(...args),
  connect: (...args) => pool.connect(...args),
} }));
const root = '/api/brain/implementation-ci';
const endpoint = root + '/audio-source/plans';
const token = 'isolated-audio-plan-http';
const actor = 'openmausbot-cecelia-infra-audio-source-6c38502a';
const revision = '3d78ec80b2810be4bf32fb23e9279b3944066828';
const tree = 'c40bcdc05083636501001ff0012d9b87285e7c9d';
const repo = 'perfectuser21/zenithjoy-toonflow';
const path = [
  'packages/nodes/videoNode/src/components/videoActions.vue',
  'apps/server/src/utils/multiTenant/runtime.ts',
  'apps/server/src/routes/ffmpeg/separateAudio.ts',
  'apps/server/src/utils/media/separateAudio.ts',
  '.github/workflows/serverBuild.yml',
];
const [requestId, otherId] = [randomUUID(), randomUUID()];
const plan = {
  request_id: requestId,
  protocol: 'canvas-audio-source-v1',
  scope_key: 'toonflow-audio',
  repo,
  baseline: { revision, tree },
  maintainer: {
    task_id: 'c31e9253-f902-4770-a972-6349f3fc1cce',
    project_id: 'c6419fcf-a99c-4f7e-bb9b-53287ef30c75',
    actor,
  },
  product: {
    project_id: 'ef2f820d-c869-42b9-adbf-fbea9598313a',
    executor_id: 'c3c68450-b6cc-40db-9d1d-dca26f7e0bd5',
    proposed_actor: 'openmausbot-zenithjoy-product-rd-audio-8fbf39eb',
  },
  binding: {
    area_id: '708dab3c-f097-4e68-b0a5-d771426c50ed',
    value_stream_id: '1489c4e5-7806-4152-a091-b7d32e202ce7',
    capability_id: '24504f18-bea5-4c36-a663-4c94c9baeee2',
    capability_code: 'video_editing',
  },
  paths: [
    { kind: 'existing_blob', path: path[0], blob: '1a3b09d81fab8b9096aac05825b68e028e487fac', sha256: 'e635b4a998eef0c8866a3e3776923afdc2019e1a309928ed4c128eff94f96ac9' },
    { kind: 'existing_blob', path: path[1], blob: '1e0ab3a64b4fefb3a80acb85b1d2ee986626ad02', sha256: '6fc6cf927d6a82c52e191ef6e3afbdfa0c582070843e441c3959f405ca96001a' },
    { kind: 'planned_path', path: path[2] },
    { kind: 'planned_path', path: path[3] },
    { kind: 'existing_blob', path: path[4], blob: 'f7cbc51b70fe3489af76d44f13c9b8ee4c9e2a80', sha256: 'ccf8c5b5d50bd9f3081846e1a9c11f346c41d6d764cd0a0785901c2af5673d19' },
  ],
  contract: {
    fields: ['directory', 'source', 'operationId', 'operation'],
    operations: ['extractAudio', 'separate'],
    max_source_seconds: 120,
    output_paths: 'server_generated',
    execute_status: 403,
  },
};
const objects = JSON.parse(gunzipSync(readFileSync(new URL('../fixtures/toonflow-audio-baseline-git.json.gz', import.meta.url))));
let mutateObject;
let reads = 0;
let admin;
let pool;
let server;
let http;
let database;

async function readObject(url, options) {
  const prefix = 'https://api.github.com/repos/' + repo + '/git/';
  expect(url.startsWith(prefix)).toBe(true);
  expect(options.redirect).toBe('error');
  reads++;
  const key = url.slice(prefix.length);
  const object = structuredClone(objects[key]);
  if (mutateObject) mutateObject(key, object);
  return object ? Response.json(object) : new Response(null, { status: 404 });
}

async function startHttp() {
  const [{ createImplementationCiRouter }, { createMapRouter }, { default: tasks }, { default: projects },
    { default: contracts }, { default: engineTasks }, { default: execution }] = await Promise.all([
    import('../../routes/implementation-ci.js'), import('../../routes/map.js'),
    import('../../routes/task-tasks.js'), import('../../routes/project-locate-routes.js'),
    import('../../routes/impact-contracts.js'), import('../../routes/tasks.js'), import('../../routes/execution.js'),
  ]);
  const app = express();
  app.use(express.json());
  const audioGitOptions = { fetchFn: readObject, resolveToken: async () => 'isolated-object-transport' };
  app.use(root, createImplementationCiRouter({ pool, audioGitOptions }));
  app.use('/api/brain/map', createMapRouter({ pool }));
  app.use('/api/brain/tasks', tasks);
  app.use('/api/brain/projects', projects);
  app.use('/api/brain', contracts);
  app.use('/api/brain/engine-status', engineTasks);
  app.use('/api/brain', execution);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  http = request(server);
}

async function stopHttp() {
  if (server) {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    server = undefined;
  }
}

function auth(call, requestActor = actor) {
  return call.set('X-Internal-Token', token).set('X-Session-Id', requestActor);
}
const post = body => auth(http.post(endpoint)).send(body);
const count = async table => (await pool.query('SELECT count(*)::int AS count FROM ' + table)).rows[0].count;

async function initDatabase() {
  database = 'toonflow_audio_test_' + randomUUID().replaceAll('-', '');
  await admin.query("CREATE DATABASE " + database + " TEMPLATE template0 ENCODING 'UTF8'");
  const env = { ...process.env, NODE_ENV: 'test', DB_NAME: database };
  delete env.DATABASE_URL;
  execFileSync(process.execPath, ['src/migrate.js'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), env, timeout: 90_000, encoding: 'utf8',
  });
  pool = new pg.Pool({ ...DB_DEFAULTS, database, max: 8 });
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  const { maintainer, product, binding } = plan;
  await pool.query("INSERT INTO projects (id,name,status) VALUES ($1,'维护项目','active'),($2,'产品项目','planning')", [maintainer.project_id, product.project_id]);
  await pool.query("INSERT INTO tasks (id,title,status,task_type,project_id,claimed_by,claimed_at) VALUES ($1,'音轨来源登记','in_progress','dev',$2,$3,now())", [maintainer.task_id, maintainer.project_id, actor]);
  await pool.query("INSERT INTO areas (id,name) VALUES ($1,'Social Media')", [binding.area_id]);
  await pool.query("INSERT INTO value_streams (id,name,status,area_id) VALUES ($1,'公域曝光','active',$2)", [binding.value_stream_id, binding.area_id]);
  await pool.query("INSERT INTO capabilities (id,name,status,capability_code,area_id,parent_journey_id) VALUES ($1,'视频剪辑','active',$2,$3,$4)",
    [binding.capability_id, binding.capability_code, binding.area_id, binding.value_stream_id]);
  await startHttp();
}

async function closeDatabase() {
  await stopHttp();
  if (pool) await pool.end();
  pool = undefined;
  if (database) await admin.query('DROP DATABASE IF EXISTS ' + database);
  database = undefined;
}

beforeAll(async () => {
  expect(['cecelia_test', 'cecelia_scratch']).toContain(DB_DEFAULTS.database);
  admin = new pg.Pool({ ...DB_DEFAULTS, database: 'postgres', max: 1 });
  await initDatabase();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await closeDatabase();
  await admin?.end();
});

it('要求维护 actor 和已配置服务 token，拒绝租户、跨项目、额外路径、假摘要和越界状态', async () => {
  expect((await http.post(endpoint).set('X-Session-Id', actor).send(plan)).status).toBe(401);
  expect((await auth(http.get(endpoint + '/' + requestId), 'other-actor')).status).toBe(403);
  expect((await auth(http.post(endpoint), plan.product.proposed_actor).send(plan)).status).toBe(403);
  expect((await auth(http.post(endpoint)).set('X-Tenant-Id', 'tenant').send(plan)).status).toBe(400);
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
  try {
    expect((await post(plan)).status).toBe(503);
  } finally {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  }
  expect((await post({ ...plan, request_id: 'bad-id' })).status).toBe(400);
  expect((await post({ ...plan, maintainer: { ...plan.maintainer, project_id: randomUUID() } })).status).toBe(403);
  expect((await post({ ...plan, product: { ...plan.product, project_id: randomUUID() } })).status).toBe(403);
  for (const input of [
    { ...plan, scope_key: 'zenithjoy-toonflow' },
    { ...plan, repo: 'outside/repo' },
    { ...plan, state: 'implemented' },
    { ...plan, assertion: { verdict: 'PASS' } },
    { ...plan, gitOptions: { command: 'anything' } },
    { ...plan, pool: 'unexpected' },
    { ...plan, paths: [...plan.paths, { kind: 'planned_path', path: 'sixth' }] },
    { ...plan, paths: [{ ...plan.paths[0], sha256: '1'.repeat(64) }, ...plan.paths.slice(1)] },
    { ...plan, paths: plan.paths.map(item => item.path === path[2] ? { ...item, sha256: '1'.repeat(64) } : item) },
    { ...plan, baseline: { revision, tree: 'c'.repeat(40) } },
  ]) expect((await post(input)).status).toBe(409);
  expect(reads).toBe(0);
});

it('通过固定 Git 读取器拒绝错误基线树、非完整树、符号链接、被占的 planned 路径和错误 blob', async () => {
  const mutations = [
    (key, data) => { if (key.startsWith('commits/')) data.tree.sha = 'a'.repeat(40); },
    (key, data) => { if (key.startsWith('trees/')) data.truncated = true; },
    (key, data) => { if (key.startsWith('trees/')) data.tree.find(item => item.path === path[0]).mode = '120000'; },
    (key, data) => { if (key.startsWith('trees/')) data.tree.push({ ...data.tree.find(item => item.path === path[0]), path: path[2] }); },
    (key, data) => { if (key.startsWith('blobs/')) data.content = Buffer.alloc(data.size).toString('base64'); },
  ];
  try {
    for (const mutation of mutations) {
      mutateObject = mutation;
      const result = await post(plan);
      expect(result.status, result.text).toBe(422);
      expect(result.body.error.code).toBe('audio_source_git_mismatch');
    }
  } finally {
    mutateObject = undefined;
  }
  expect((await auth(http.get(endpoint + '/' + requestId))).status).toBe(404);
});

it('逐层摘要拒绝缺失深层文件、假子树、缺父目录和重复路径，且没有计划写入', async () => {
  const directory = 'apps/server/src/routes/ffmpeg';
  const deepFile = directory + '/cancel.ts';
  const mutations = [
    entries => entries.splice(entries.findIndex(entry => entry.path === deepFile && entry.mode === '100644'), 1),
    entries => { entries.find(entry => entry.path === directory).sha = 'a'.repeat(40); },
    entries => entries.splice(entries.findIndex(entry => entry.path === directory), 1),
    entries => entries.push({ ...entries.find(entry => entry.path === deepFile) }),
    entries => { entries.find(entry => entry.path === deepFile).type = 'commit'; },
    entries => { entries.find(entry => entry.path === deepFile).path = directory + '/./cancel.ts'; },
  ];
  try {
    for (const changeEntries of mutations) {
      mutateObject = (key, data) => {
        if (key.startsWith('trees/')) changeEntries(data.tree);
      };
      const result = await post(plan);
      expect(result.status).toBe(422);
      expect(result.body.error.code).toBe('audio_source_git_mismatch');
    }
  } finally {
    mutateObject = undefined;
  }
  expect(await count('audio_source_plans')).toBe(0);
});

it('拒绝失效 claim、非执行任务、错任务项目、失效产品和错父链', async () => {
  for (const [change, reset, params, code] of [
    ["UPDATE tasks SET claimed_by='another-actor' WHERE id=$1", 'UPDATE tasks SET claimed_by=$2 WHERE id=$1', [plan.maintainer.task_id, actor], 'audio_source_maintainer_claim_invalid'],
    ["UPDATE tasks SET claimed_at=NULL WHERE id=$1", 'UPDATE tasks SET claimed_at=now() WHERE id=$1', [plan.maintainer.task_id], 'audio_source_maintainer_claim_invalid'],
    ["UPDATE tasks SET status='queued' WHERE id=$1", "UPDATE tasks SET status='in_progress' WHERE id=$1", [plan.maintainer.task_id], 'audio_source_maintainer_claim_invalid'],
    ["UPDATE tasks SET project_id=NULL WHERE id=$1", 'UPDATE tasks SET project_id=$2 WHERE id=$1', [plan.maintainer.task_id, plan.maintainer.project_id], 'audio_source_maintainer_claim_invalid'],
    ["UPDATE projects SET status='cancelled' WHERE id=$1", "UPDATE projects SET status='planning' WHERE id=$1", [plan.product.project_id], 'audio_source_product_project_invalid'],
    ["UPDATE value_streams SET area_id=NULL WHERE id=$1", 'UPDATE value_streams SET area_id=$2 WHERE id=$1', [plan.binding.value_stream_id, plan.binding.area_id], 'audio_source_capability_chain_invalid'],
  ]) {
    await pool.query(change, params.slice(0, 1));
    try {
      const result = await post(plan);
      expect(result.status, result.text).toBe(409);
      expect(result.body.error.code).toBe(code);
    } finally {
      await pool.query(reset, params);
    }
  }
  expect((await auth(http.get(endpoint + '/' + requestId))).status).toBe(404);
});

it('并发只登记一次，保留最初收据，重启读回仍是计划', async () => {
  const evidenceTables = ['map_scope_repositories', 'canvas_batch_source_slices', 'workflows', 'activities', 'steps', 'activity_cells'];
  const before = await Promise.all(evidenceTables.map(count));
  const results = await Promise.all(Array.from({ length: 5 }, () => post(plan)));
  expect(results.map(result => result.status).sort()).toEqual([200, 200, 200, 200, 201]);
  const created = results.find(result => result.status === 201).body;
  const { receipt } = created;
  expect(created.replayed).toBe(false);
  expect(receipt).toStrictEqual({
    request_id: requestId,
    scope_key: 'toonflow-audio',
    state: 'planned',
    plan_sha256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    plan,
    registered_at: expect.any(String),
  });
  for (const result of results.filter(item => item.status === 200)) {
    expect(result.body).toEqual({ receipt, replayed: true });
  }
  expect(await count('audio_source_plans')).toBe(1);
  expect((await post({ ...plan, request_id: otherId })).body.error.code).toBe('audio_source_plan_conflict');
  expect((await post({ ...plan, state: 'implemented' })).body.error.code).toBe('audio_source_request_conflict');
  await expect(pool.query("UPDATE audio_source_plans SET state='implemented'")).rejects.toMatchObject({ code: '55000' });
  await expect(pool.query('DELETE FROM audio_source_plans')).rejects.toMatchObject({ code: '55000' });
  await expect(pool.query('TRUNCATE audio_source_plans')).rejects.toMatchObject({ code: '0A000' });
  await expect(pool.query('TRUNCATE audio_source_plans CASCADE')).rejects.toMatchObject({ code: '55000' });

  await stopHttp();
  await pool.end();
  pool = new pg.Pool({ ...DB_DEFAULTS, database, max: 8 });
  await startHttp();
  const gitReads = reads;
  const readback = await auth(http.get(endpoint + '/' + requestId));
  expect(readback.status).toBe(200);
  expect(readback.body).toEqual({ receipt });
  const reordered = {
    ...Object.fromEntries(Object.entries(plan).reverse()),
    baseline: { tree, revision },
  };
  await pool.query("UPDATE tasks SET claimed_by=NULL, claimed_at=NULL WHERE id=$1", [plan.maintainer.task_id]);
  expect((await post(reordered)).body).toEqual({ receipt, replayed: true });
  expect(reads).toBe(gitReads);
  expect((await auth(http.get(endpoint + '/' + otherId))).status).toBe(404);
  expect((await auth(http.post(root + '/repositories')).send({
    scope_key: plan.scope_key, repo, adapter_key: plan.protocol, adapter_config: {},
  })).body.error.code).toBe('canvas_source_policy_mismatch');
  expect((await auth(http.post('/api/brain/map/radius')).send({
    repo, base_revision: revision, changed_files: [path[0]],
  })).body.code).toBe('canvas_source_slice_unavailable');
  expect(await Promise.all(evidenceTables.map(count))).toEqual(before);
});
const sourcePointer = {
  request_id: requestId,
  plan_sha256: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
};
const productActor = plan.product.proposed_actor;
const taskBody = {
  title: '音轨计划正式建单',
  task_type: 'dev',
  change_kind: 'capability_change',
  mutation_intent: 'write',
  project_id: plan.product.project_id,
  repo_hint: repo,
  map_scope_hint: ['video_editing'],
  branch: 'cp-audio-planned-http',
  base_sha: revision,
  audio_source_plan: sourcePointer,
  payload: { headed_manual: true },
};
const tasksEndpoint = '/api/brain/tasks';
const productPost = (url, body) => auth(http.post(url), productActor).send(body);
const projectTasksEndpoint = '/api/brain/projects/' + plan.product.project_id + '/tasks';
const expectedError = async (call, status, code) => {
  const response = await call;
  expect(response.status, response.text).toBe(status);
  expect(response.body.error).toBe(code);
};

it('身份、工作流控制字段、固定计划范围与标题冲突都在正常建单入口拒绝', async () => {
  await assertAudioPlanControllerFieldsRejected({ post: productPost, route: tasksEndpoint, body: taskBody, count });
  await expectedError(http.post(tasksEndpoint).set('X-Session-Id', productActor).send(taskBody), 401, 'audio_source_auth_required');
  await expectedError(auth(http.post(tasksEndpoint), actor).send({ ...taskBody, actor: productActor }), 403, 'audio_source_actor_mismatch');
  await expectedError(auth(http.post(projectTasksEndpoint), productActor).set('X-Tenant-Id', 'sample').send(taskBody), 400, 'audio_source_global_scope_required');
  for (const body of [
    { repo_hint: 'outside/repo' }, { repo_hint: 'zenithjoy-toonflow' }, { project_id: plan.maintainer.project_id },
    { map_scope_hint: ['batch_mashup'] }, { base_sha: 'a'.repeat(40) }, { branch: 'main' },
    { task_type: 'codex_dev' }, { payload: { headed_manual: false } }, { payload: { headed_manual: true, base_repo: 'outside/repo' } },
  ]) await expectedError(productPost(tasksEndpoint, { ...taskBody, ...body }), 409, 'audio_source_plan_route_mismatch');
  for (const body of [
    { status: 'in_progress' }, { status: 'completed' }, { executor_kind: 'external-worker' },
    { head_revision: revision }, { payload: { headed_manual: true, dedup_by_notion_page: true } },
  ]) await expectedError(productPost(tasksEndpoint, { ...taskBody, ...body }), 400, 'audio_source_plan_request_invalid');
  for (const pointer of [null, { ...sourcePointer, paths: path }]) {
    await expectedError(productPost(tasksEndpoint, { ...taskBody, audio_source_plan: pointer }), 400, 'audio_source_plan_pointer_invalid');
  }
  await expectedError(productPost(tasksEndpoint, { ...taskBody, audio_source_plan: { ...sourcePointer, plan_sha256: 'a'.repeat(64) } }), 409, 'audio_source_plan_digest_mismatch');
  await expectedError(productPost(tasksEndpoint, { ...taskBody, audio_source_plan: { ...sourcePointer, request_id: otherId } }), 404, 'audio_source_plan_not_found');
  await expectedError(productPost(projectTasksEndpoint, { ...taskBody, project_id: plan.maintainer.project_id }), 409, 'audio_source_plan_route_mismatch');
  const title = '另一来源的同名活跃任务';
  const ordinary = await productPost(tasksEndpoint, { title, project_id: plan.product.project_id, task_type: 'research', domain: 'research' });
  expect(ordinary.status, ordinary.text).toBe(201);
  await expectedError(productPost(projectTasksEndpoint, { ...taskBody, title, depends_on: [] }), 409, 'audio_source_plan_task_conflict');
  expect((await auth(http.get(tasksEndpoint + '/' + ordinary.body.id), productActor)).body.payload).not.toHaveProperty('recurrence_requests');
});

it('登记的固定五路径计划通过并发建单、同源重放、原子领取和计划评估', async () => {
  const concurrent = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    productPost(index % 2 ? tasksEndpoint : projectTasksEndpoint, {
      ...taskBody, source_id: index < 2 ? 'audio-source-normal' : 'audio-replay-' + index, depends_on: [],
    })));
  expect(concurrent.map(result => result.status).sort(), concurrent.map(result => result.body.error ?? result.status).join(', ')).toEqual([200, 200, 200, 200, 200, 201]);
  const created = concurrent.find(result => result.status === 201);
  const taskId = created.body.id;
  for (const result of concurrent.filter(result => result.status === 200)) {
    expect(result.body).toMatchObject({ id: taskId, deduplicated: true });
  }
  expect((await productPost(tasksEndpoint, { ...taskBody, source_id: 'audio-source-normal' })).body).toMatchObject({ id: taskId, deduplicated: true });
  expect(created.body).toMatchObject({ status: 'queued', task_type: 'dev', project_id: plan.product.project_id });
  expect(created.body.payload).toMatchObject({ repo, map_scope: ['video_editing'], base_sha: revision });
  const url = tasksEndpoint + '/' + created.body.id;
  const read = await auth(http.get(url), productActor);
  expect(read.status, read.text).toBe(200);
  expect(read.body.payload).toMatchObject({
    routing_receipt_id: created.body.payload.routing_receipt_id, audio_source_plan: sourcePointer,
  });
  const receipts = await pool.query('SELECT * FROM work_routing_receipts WHERE audio_source_plan_id=$1', [requestId]);
  expect(receipts.rows).toHaveLength(1);
  expect(receipts.rows[0]).toMatchObject({
    id: read.body.payload.routing_receipt_id, task_id: taskId, map_scope_validation_version: 'audio-source-planned-v1',
    evidence: { audio_source_plan: sourcePointer, branch: taskBody.branch, base_sha: revision },
  });
  for (const body of [{ branch: 'cp-another-branch' }, { title: '另建相同计划' }]) {
    await expectedError(productPost(tasksEndpoint, { ...taskBody, ...body, source_id: 'audio-source-normal' }), 409, 'audio_source_plan_task_conflict');
    await expectedError(productPost(projectTasksEndpoint, { ...taskBody, ...body, depends_on: [] }), 409, 'audio_source_plan_task_conflict');
  }
  const batchBody = { ...taskBody };
  delete batchBody.audio_source_plan;
  await expectedError(productPost(tasksEndpoint, batchBody), 409, 'audio_source_plan_task_conflict');
  expect((await auth(http.get(url))).body.payload).not.toHaveProperty('recurrence_requests');
  await expect(pool.query("UPDATE tasks SET payload=payload-'audio_source_plan' WHERE id=$1", [taskId])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query("UPDATE tasks SET project_id=NULL WHERE id=$1", [taskId])).rejects.toMatchObject({ code: '23514' });
  const claimBody = { claimer: productActor, start: true, lease_seconds: 300 };
  await expectedError(http.post(url + '/claim').set('X-Session-Id', productActor).send(claimBody), 401, 'audio_source_auth_required');
  await expectedError(auth(http.post(url + '/claim'), actor).send(claimBody), 403, 'audio_source_actor_mismatch');
  await expectedError(productPost(url + '/claim', { ...claimBody, claimer: actor }), 403, 'audio_source_actor_mismatch');
  await expectedError(productPost(url + '/claim', { ...claimBody, executor_kind: 'external-worker' }), 403, 'audio_source_executor_mismatch');
  await expectedError(productPost(url + '/claim', { claimer: productActor }), 409, 'audio_source_atomic_claim_required');
  for (const patchUrl of [url, '/api/brain/engine-status/tasks/' + taskId]) {
    await expectedError(auth(http.patch(patchUrl), productActor).send({ status: 'in_progress' }), 409, 'audio_source_atomic_claim_required');
  }
  await expectedError(productPost('/api/brain/dispatch-now', { task_id: taskId }), 409, 'agent_repo_unsupported');
  await expectedError(productPost('/api/brain/execution-callback', { task_id: taskId, status: 'running' }), 409, 'agent_repo_unsupported');
  const contenders = await Promise.all([productPost(url + '/claim', claimBody), productPost(url + '/claim', claimBody)]);
  expect(contenders.map(item => item.status).sort()).toEqual([200, 409]);
  const claim = contenders.find(item => item.status === 200);
  expect(claim.body).toMatchObject({ status: 'in_progress', claimed_by: productActor, executor_kind: 'headed-session' });
  const evaluation = { audio_source_plan: sourcePointer, base_revision: revision, planned_paths: path, claim_epoch: claim.body.claim_epoch };
  const evaluated = await productPost(url + '/plan-evaluate', evaluation);
  expect(evaluated.status, evaluated.text).toBe(200);
  expect(evaluated.body).toMatchObject({
    phase: 'planned', task_id: created.body.id, audio_source_plan: sourcePointer,
    base_revision: revision, repo, planned_paths: path, implementation_admitted: false, business_verified: false,
  });
  for (const key of ['freshness', 'projection', 'required_assertions', 'head_revision']) {
    expect(evaluated.body).not.toHaveProperty(key);
  }
  await expectedError(http.post(url + '/plan-evaluate').set('X-Session-Id', productActor).send(evaluation), 401, 'audio_source_auth_required');
  for (const fields of [{ head_revision: revision }, { projection_digest: 'a'.repeat(64) }, { affected_capabilities: [] }]) {
    await expectedError(productPost(url + '/plan-evaluate', { ...evaluation, ...fields }), 400, 'audio_source_plan_evaluation_invalid');
  }
  for (const fields of [{ planned_paths: path.slice(1) }, { planned_paths: [...path.slice(1), path[1]] }, { base_revision: 'a'.repeat(40) }]) {
    await expectedError(productPost(url + '/plan-evaluate', { ...evaluation, ...fields }), 409, 'audio_source_plan_scope_mismatch');
  }
  await expectedError(productPost(url + '/plan-evaluate', { ...evaluation, claim_epoch: '2000-01-01 00:00:00+00' }), 409, 'audio_source_plan_claim_mismatch');
  const otherTask = await productPost(tasksEndpoint, { title: '非计划任务', task_type: 'research', domain: 'research' });
  expect(otherTask.status, otherTask.text).toBe(201);
  await expectedError(productPost(tasksEndpoint + '/' + otherTask.body.id + '/plan-evaluate', evaluation), 409, 'audio_source_plan_route_mismatch');
  for (const repository of [repo, 'perfectuser21/cecelia']) {
    const active = await productPost(url + '/impact-contract/evaluate', {
      repo: repository, change_kind: 'capability_change', base_revision: revision,
      affected_capabilities: [{ capability_id: 'video_editing' }], required_assertions: [],
    });
    expect(active.status, active.text).toBe(409);
    expect(active.body.reason).toBe('audio_source_implementation_required');
  }
  await expectedError(auth(http.get(url + '/impact-contract'), productActor), 409, 'audio_source_implementation_required');
  const diff = await productPost(url + '/impact-contract/diff-evaluate', { head_revision: 'a'.repeat(40), changed_files: path, repo });
  expect(diff.status, diff.text).toBe(409);
  expect(diff.body).toMatchObject({ gate: 'impact_unknown', reason: 'audio_source_implementation_required', retryable: false });
  const { persistImpactContract } = await import('../../impact-contract/contract-store.js');
  const assertionId = 'packages/brain/src/impact-contract/__tests__/contract-store.test.js';
  const active = {
    task_id: taskId, repo: 'perfectuser21/cecelia', base_revision: revision, change_kind: 'capability_change',
    manifest_digest: 'a'.repeat(64), projection_digest: 'b'.repeat(64),
  };
  await expect(persistImpactContract(pool, { ...active, contract_body: {
    ...active, affected_capabilities: [{ capability_id: 'video_editing' }],
    required_assertions: [{
      assertion_id: assertionId, command: `npx vitest run ${assertionId}`, covers_capability_ids: ['video_editing'],
      journey_step_link_id: randomUUID(), assertion_revision: 1,
      assertion_digest: createHash('sha256').update(assertionId).digest('hex'),
    }],
  } })).rejects.toMatchObject({ code: 'audio_source_implementation_required' });
  expect(await count('harness_impact_contracts')).toBe(0);
  const snapshot = await auth(http.get(root + '/snapshot').query({ scope: plan.scope_key, repo, revision }));
  expect(snapshot.status, snapshot.text).toBe(200);
  expect(snapshot.body.snapshot).toMatchObject({ status: 'unknown', definitions: { workflows: [], activities: [] }, assertions: [] });
  expect(snapshot.body.snapshot.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'scope_repository_missing' })]));
  const leaseBody = { claimer: productActor, claim_epoch: claim.body.claim_epoch };
  for (const suffix of ['/heartbeat', '/lease/release']) {
    await expectedError(http.post(url + suffix).set('X-Session-Id', productActor).send(leaseBody), 401, 'audio_source_auth_required');
    await expectedError(auth(http.post(url + suffix), actor).send(leaseBody), 403, 'audio_source_actor_mismatch');
  }
  await expectedError(productPost(url + '/heartbeat', { claimer: productActor }), 409, 'lease_lost');
  await expectedError(productPost(url + '/lease/release', { claimer: productActor }), 409, 'audio_source_plan_claim_mismatch');
  expect((await productPost(url + '/heartbeat', leaseBody)).body).toMatchObject({ ok: true, heartbeat_count: 1 });
  await expectedError(productPost(url + '/lease/finish', { ...leaseBody, status: 'completed', result: {} }), 409, 'lease_finish_not_allowed');
  await assertAudioPlanLeaseLifecycle({ db: pool, post: productPost, get: path => auth(http.get(path), productActor),
    url, task: created.body, claim: claim.body, evaluation,
    replay: () => productPost(tasksEndpoint, { ...taskBody, source_id: 'audio-source-normal' }) });
});
it('空库的项目入口可首写，普通入口用相同来源读回同一任务', async () => {
  await closeDatabase();
  await initDatabase();
  expect((await post(plan)).status).toBe(201);
  const body = { ...taskBody, source_id: 'audio-project-first', depends_on: [] };
  await assertAudioPlanControllerFieldsRejected({ post: productPost, route: projectTasksEndpoint, body, count });
  const created = await productPost(projectTasksEndpoint, body);
  expect(created.status, created.text).toBe(201);
  const replay = await productPost(tasksEndpoint, body);
  expect(replay.status, replay.text).toBe(200);
  expect(replay.body).toMatchObject({ id: created.body.id, deduplicated: true });
  await assertAudioPlanStatusWritesRejected({
    patch: (path, body) => auth(http.patch(path), productActor).send(body), remove: path => auth(http.delete(path), productActor),
    taskId: created.body.id, get: path => auth(http.get(path), productActor),
  });
}, 120_000);
