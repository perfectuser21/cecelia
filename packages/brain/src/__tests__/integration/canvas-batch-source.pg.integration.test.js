import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { canvasStorageReviewCases } from '../fixtures/canvas-storage-review-cases.js';
import { canvasSourceForwardCases, withoutCanvasGraphEdge } from '../fixtures/canvas-source-forward-cases.js';
import { seedActiveF1 } from '../fixtures/work-routing-fixture.js';
import { verifyCanvasDispatchNow, verifyCanvasExecutionCallbacks } from '../fixtures/canvas-task-entrypoint-cases.js';
const holder = vi.hoisted(() => ({ pool: null, launch: vi.fn(), storage: null, scopes: new Map() }));
vi.mock('../../lib/canvas-storage-policy.js', async original => {
  const policy = await original();
  return {
    ...policy,
    readCanvasStoragePolicy: (_record, scope) => policy.readCanvasStoragePolicy(
      (scope && scope !== policy.CANVAS_STORAGE_SCOPE ? holder.scopes.get(scope) : holder.storage)?.approval ?? null,
      scope,
    ),
  };
});
vi.mock('../../executor.js', async original => ({
  ...await original(),
  triggerCeceliaRun: holder.launch,
}));
vi.mock('../../db.js', () => ({ default: {
  query: (...args) => holder.pool.query(...args),
  connect: (...args) => holder.pool.connect(...args),
} }));
const registry = 'zenithjoy-toonflow';
const physicalRepo = 'perfectuser21/zenithjoy-toonflow';
const base = '4c6075e767188fd7f3031ec3a5f253ce7849127c';
const decisionId = '0c2772f5-b9b2-4893-a2d8-a52156cdbe4d';
const workflowId = '82896175-b0e1-46aa-b746-e14e13d5e65f';
const capabilityId = '24504f18-bea5-4c36-a663-4c94c9baeee2';
const streamId = '1489c4e5-7806-4152-a091-b7d32e202ce7';
const node = 'batch_mashup';
const implPath = 'packages/nodes/mashupNode/src/mashupBatch.ts';
const assertionPath = 'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts';
const token = 'isolated-canvas-http-fixture';
const registration = {
  scope_key: registry,
  repo: registry,
  adapter_key: 'canvas-batch-source-v1',
  adapter_config: { source_repo: physicalRepo, source_revision: base },
};
const gitFixture = JSON.parse(gunzipSync(readFileSync(
  new URL('../fixtures/canvas-batch-fixed-git.json.gz', import.meta.url),
)));
const comparisons = JSON.parse(readFileSync(
  new URL('../fixtures/canvas-batch-git-comparisons.json', import.meta.url),
  'utf8',
));
const realGitObjects = 'https://api.github.com/repos/' + physicalRepo + '/git/';
const realCompare = 'https://api.github.com/repos/' + physicalRepo + '/compare/';
const observations = [];
let mutateResponse;
let admin;
let databaseName;
let http;
let server;
let projectId;
let taskId;
let slice;
let contract;
const prior = {};
function fixtureFetch(url, options) {
  expect(options.redirect).toBe('error');
  let body;
  for (const fixture of holder.scopes.values()) body ??= fixture.github[url];
  body ??= holder.storage?.github[url];
  if (!body && url.startsWith(realGitObjects)) body = gitFixture[url.slice(realGitObjects.length)];
  if (!body && url.startsWith(realCompare)) {
    const entry = Object.values(comparisons).find(item => (
      url === `${realCompare}${item.response.base_commit.sha}...${item.head}?per_page=100`
    ));
    body = entry?.response;
  }
  if (!body) return new Response(null, { status: 404 });
  const document = structuredClone(body);
  mutateResponse?.(url, document);
  return Response.json(document);
}
function setEnv(key, value) {
  prior[key] = process.env[key];
  process.env[key] = value;
}
async function post(path, body, status) {
  const result = await http.post('/api/brain' + path).set('X-Internal-Token', token).send(body);
  observations.push({ path, status: result.status, body: result.body });
  expect(result.status, `${path} ${body.base_revision ?? ''}: ${JSON.stringify(result.body)}`).toBe(status);
  return result.body;
}
const regPath = '/implementation-ci/repositories';
const radiusPath = '/map/radius';
const taskPath = () => `/projects/${projectId}/tasks`;
const submissionPath = () => `/tasks/${taskId}/impact-contract`;
const radiusBody = overrides => ({
  repo: physicalRepo, base_revision: base, changed_files: [implPath], ...overrides,
});
const projectTaskBody = overrides => ({
  title: 'Canvas 批量混剪验证 ' + randomUUID(), task_type: 'dev', change_kind: 'capability_change',
  repo_hint: physicalRepo, map_scope_hint: [node], depends_on: [],
  payload: { headed_manual: true, branch: 'cp-canvas-pg-integration', base_sha: base },
  ...overrides,
});
const contractBody = overrides => ({
  change_kind: 'capability_change', repo: physicalRepo, base_revision: base,
  affected_capabilities: [{ capability_id: node }], required_assertions: [], ...overrides,
});
beforeAll(async () => {
  expect(['cecelia_test', 'cecelia_scratch']).toContain(DB_DEFAULTS.database);
  databaseName = 'canvas_test_' + randomUUID().replaceAll('-', '');
  admin = new pg.Pool({ ...DB_DEFAULTS, database: 'postgres', max: 1 });
  await admin.query(`CREATE DATABASE ${databaseName}`);
  const env = { ...process.env, NODE_ENV: 'test', DB_NAME: databaseName };
  delete env.DATABASE_URL;
  execFileSync(process.execPath, ['src/migrate.js'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)), env, timeout: 90000,
  });
  holder.pool = new pg.Pool({ ...DB_DEFAULTS, database: databaseName, max: 8 });
  const { rows: [identity] } = await holder.pool.query(
    'SELECT current_database() AS database, inet_server_port() AS port, (SELECT MAX(version::int) FROM schema_version) AS schema_version',
  );
  expect(identity).toMatchObject({ database: databaseName, port: DB_DEFAULTS.port });
  observations.push({ identity });
  const gitOptions = { fetchFn: fixtureFetch, resolveToken: async () => 'fixture-transport' };
  const app = express();
  app.use(express.json());
  const [
    { createImplementationCiRouter }, { createMapRouter }, { default: projects },
    { default: tasks }, { default: contracts }, { default: engineTasks }, { default: actions },
    { default: execution },
  ] = await Promise.all([
    import('../../routes/implementation-ci.js'), import('../../routes/map.js'),
    import('../../routes/project-locate-routes.js'), import('../../routes/task-tasks.js'),
    import('../../routes/impact-contracts.js'), import('../../routes/tasks.js'), import('../../routes/actions.js'),
    import('../../routes/execution.js'),
  ]);
  const storageRouter = createImplementationCiRouter({ canvasGitOptions: gitOptions });
  const recoveryRouter = createImplementationCiRouter({ canvasGitOptions: gitOptions });
  const implementationRouter = createImplementationCiRouter({ canvasGitOptions: gitOptions });
  app.use('/api/brain/implementation-ci', (req, res, next) => (
    req.path.startsWith('/canvas-storage/') ? storageRouter
      : req.path.startsWith('/canvas-staging-wan-release-recovery/') ? recoveryRouter : implementationRouter
  )(req, res, next));
  app.use('/api/brain/map', createMapRouter({ canvasGitOptions: gitOptions }));
  app.use('/api/brain/projects', projects);
  app.use('/api/brain/tasks', tasks);
  app.use('/api/brain', contracts);
  app.use('/api/brain/engine-status', engineTasks);
  app.use('/api/brain', actions);
  app.use('/api/brain', execution);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  http = request(server);
  setEnv('CECELIA_INTERNAL_TOKEN', token);
  setEnv('CECELIA_MAP_RADIUS_URL', `http://127.0.0.1:${server.address().port}/api/brain/map/radius`);
  setEnv('CECELIA_MAP_REPO_SCOPES', 'cecelia=cecelia,perfectuser21/cecelia=cecelia,legacy-canvas-check=legacy-canvas-check');
  projectId = randomUUID();
  await holder.pool.query("INSERT INTO projects(id,name,status) VALUES ($1,'Canvas 隔离集成测试','active')", [projectId]);
  await holder.pool.query("INSERT INTO decisions(id,topic,status) VALUES($1,'Canvas 社媒归属固定决策 fixture','active')", [decisionId]);
  await holder.pool.query("INSERT INTO value_streams(id,name,status) VALUES($1,'公域曝光','active')", [streamId]);
  await holder.pool.query(
    "INSERT INTO capabilities(id,name,status,capability_code,parent_journey_id) VALUES($1,'视频剪辑','active','video_editing',$2)",
    [capabilityId, streamId],
  );
  await holder.pool.query(
    "INSERT INTO workflows(id,key,name,capability_id,status,channel,version) VALUES($1,'video_batch_remix','批量混剪',$2,'active','internal','1.0')",
    [workflowId, capabilityId],
  );
}, 120_000);
afterAll(async () => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server) {
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  }
  if (holder.pool) await holder.pool.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  }
  if (process.env.CANVAS_CANDIDATE_OBSERVATIONS) {
    writeFileSync(process.env.CANVAS_CANDIDATE_OBSERVATIONS, JSON.stringify(observations, null, 2) + '\n');
  }
});
it('拒绝未登记来源、通用仓库登记抢占、调用者证据和遭篡改的固定 Git 对象', async () => {
  expect((await post(taskPath(), projectTaskBody(), 400)).reason_code).toBe('repo_unknown');
  expect((await post(radiusPath, radiusBody(), 409)).code).toBe('canvas_source_slice_unavailable');
  await http.post('/api/brain' + regPath).send(registration).expect(401);
  for (const [repo, sourceRepo] of [[registry, physicalRepo], ['an-alias', physicalRepo],
    ['other/' + registry, 'other/' + registry], ['unrelated', 'other/unrelated']]) {
    await post(regPath, {
      scope_key: repo === 'unrelated' ? registry : 'cecelia',
      repo, adapter_key: 'legacy-ledger-v1', adapter_config: { source_repo: sourceRepo },
    }, 409);
  }
  for (const change of [
    { scope_key: 'zenithjoy-workspace' }, { status: 'verified' },
    { adapter_config: { ...registration.adapter_config, source_revision: 'b'.repeat(40) } },
    { adapter_config: { ...registration.adapter_config, source_repo: 'other/' + registry } },
    { adapter_config: { ...registration.adapter_config, paths: ['anything'] } },
  ]) expect((await post(regPath, { ...registration, ...change }, 409)).error.code).toBe('canvas_source_policy_mismatch');
  const mutations = [
    (url, body) => { if (url.includes('/commits/')) body.tree.sha = 'c'.repeat(40); },
    (url, body) => { if (url.includes('/trees/')) body.truncated = true; },
    (url, body) => { if (url.includes('/trees/')) body.tree.find(item => item.path === implPath).sha = 'd'.repeat(40); },
    (url, body) => { if (url.includes('/blobs/')) body.content = Buffer.from('altered').toString('base64'); },
  ];
  for (const mutation of mutations) {
    mutateResponse = mutation;
    try {
      expect((await post(regPath, registration, 422)).error.code).toBe('definition_source_invalid');
    } finally {
      mutateResponse = null;
    }
  }
  const { rows } = await holder.pool.query('SELECT * FROM map_scope_repositories WHERE repo=$1', [registry]);
  expect(rows).toEqual([]);
});

it('正式登记原子生成单一版本的固定源码、图投影和真实断言格子，并支持并发重放', async () => {
  const responses = await Promise.all([1, 2].map(() =>
    http.post('/api/brain' + regPath).set('X-Internal-Token', token).send(registration)));
  for (const response of responses) observations.push({ path: regPath, status: response.status, body: response.body });
  expect(responses.map(result => result.status).sort(), JSON.stringify(responses.map(result => result.body))).toEqual([200, 201]);
  const first = responses.find(result => result.status === 201).body;
  const replay = responses.find(result => result.status === 200).body;
  expect(first.created).toBe(true);
  expect(replay).toEqual({ created: false, slice: first.slice });
  slice = first.slice;
  expect(slice).toMatchObject({ scope_key: registry, source_repo: physicalRepo, source_revision: base });
  expect(slice.manifest.capabilities.map(item => item.key)).toEqual([node]);
  expect(slice.fact_revisions).toEqual({ [registry]: base });
  const { rows: [identity] } = await holder.pool.query(
    `SELECT w.current_definition_version_id, w.contract_sync_revision, w.source_repo, w.version,
            ar.workflow_id, c.assertion_ref, c.assertion_source_repo, s.source_sha256
       FROM workflows w JOIN workflow_activity_refs ar ON ar.workflow_id=w.id
       JOIN activity_cells c ON c.step_id=ar.activity_id
       JOIN steps s ON s.activity_id=ar.activity_id
      WHERE w.id=$1 AND c.id=$2`, [workflowId, slice.assertion_cell_id],
  );
  expect(identity).toMatchObject({
    workflow_id: workflowId, source_repo: null, current_definition_version_id: null,
    contract_sync_revision: '0', version: '1.0', assertion_source_repo: physicalRepo,
    source_sha256: '62956517874428b28126ccd3b8788da65652a9a136945ccdc8de55f4ec8020e2',
    assertion_ref: `manual:bun test ${assertionPath} --test-name-pattern=groups`,
  });
  const facts = await holder.pool.query('SELECT kind FROM fact_snapshot_headers WHERE repo=$1', [registry]);
  expect(facts.rows).toEqual([{ kind: 'graph' }]);
});

it('项目入口只允许现役批量混剪有头开发，并通过同一真实任务入口领取', async () => {
  for (const hint of [registry, physicalRepo, `https://github.com/${physicalRepo}.git`, `git@github.com:${physicalRepo}.git`]) {
    const task = await post(taskPath(), projectTaskBody({ repo_hint: hint }), 201);
    expect(task.payload.repo).toBe(registry);
    const { rows: [receipt] } = await holder.pool.query('SELECT * FROM work_routing_receipts WHERE task_id=$1', [task.id]);
    expect(receipt).toMatchObject({
      pipeline: 'headed_development', repo: registry, map_scope: [node], impact_contract_required: true,
      evidence: { base_sha: base, canvas_source_slice: slice.policy_sha256 },
    });
    const claim = await post(`/tasks/${task.id}/claim`, { claimer: 'isolated-canvas-headed-test' }, 200);
    expect(claim.executor_kind).toBe('headed-session');
    taskId = task.id;
  }
  for (const map_scope_hint of [['passive_reception'], ['F1'], ['video_batch_remix'], ['public_exposure'],
    ['028570eb-b461-4bfe-802a-d450ab59de73'], [node, 'F1'], []]) {
    const denied = await post(taskPath(), projectTaskBody({ map_scope_hint }), 500);
    expect(denied.details).toBe('routing_map_scope_unresolved');
  }
  const request = projectTaskBody();
  for (const [payload, code] of [
    [{ ...request.payload, headed_manual: false }, 'agent_repo_unsupported'],
    [{ ...request.payload, base_sha: 'b'.repeat(40) }, 'canvas_source_revision_mismatch'],
  ]) expect((await post(taskPath(), { ...request, payload }, 500)).details).toBe(code);
});

it('Toonflow 中央技能配置只登记受信 master 基线的独立有头任务', async () => {
  const scope = 'toonflow_coding_bootstrap';
  const master = '23fae90c75b2b696bde7915eee326518d0648583';
  const payload = { headed_manual: true, branch: 'cp-toonflow-coding-bootstrap', base_sha: master };
  const body = overrides => projectTaskBody({ title: 'Toonflow 中央开发技能配置 ' + randomUUID(),
    map_scope_hint: [scope], payload, ...overrides });

  const task = await post(taskPath(), body(), 201);
  const { rows: [receipt] } = await holder.pool.query('SELECT * FROM work_routing_receipts WHERE task_id=$1', [task.id]);
  expect(receipt).toMatchObject({
    repo: registry, pipeline: 'headed_development', map_scope: [scope],
    evidence: { base_sha: master, base_ref: 'refs/heads/master' },
  });
  expect(receipt.evidence.canvas_source_slice).toBeUndefined();
  const claim = await post(`/tasks/${task.id}/claim`, { claimer: 'isolated-toonflow-bootstrap' }, 200);
  expect(claim.executor_kind).toBe('headed-session');

  const update = result => http.patch(`/api/brain/engine-status/tasks/${task.id}`).set('X-Internal-Token', token).send(result);
  expect((await update({ status: 'in_progress' })).status).toBe(200);
  const noPr = await update({ status: 'completed_no_pr' });
  expect(noPr.status).toBe(409);
  expect(noPr.body.code).toBe('TOONFLOW_BOOTSTRAP_REQUIRES_PR');
  const head = 'c'.repeat(40);
  const pr = 113;
  const candidate = { actor: 'isolated-toonflow-bootstrap', task_id: task.id, repo: physicalRepo,
    pr_number: pr, pr_url: `https://github.com/${physicalRepo}/pull/${pr}`, head_sha: head,
    pr_state: 'OPEN', merged: false, stage: 'candidate' };
  const pull = { number: pr, state: 'open', draft: false, merged: false,
    base: { ref: 'master', sha: master, repo: { full_name: physicalRepo } },
    head: { ref: payload.branch, sha: head, repo: { full_name: physicalRepo } } };
  const diff = { status: 'ahead', base_commit: { sha: master }, merge_base_commit: { sha: master },
    commits: [{ sha: head }], total_commits: 1, ahead_by: 1, behind_by: 0,
    files: [{ filename: 'apps/server/src/router.ts', status: 'modified' }] };
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'isolated-toonflow-fixture';
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    expect(options.redirect).toBe('error');
    if (String(url) === `https://api.github.com/repos/${physicalRepo}/pulls/${pr}`) {
      expect(url).toBeInstanceOf(URL);
      expect(url.origin).toBe('https://api.github.com');
      expect(url.pathname).toBe(`/repos/${physicalRepo}/pulls/${pr}`);
      expect(url.search).toBe('');
      return Response.json(pull);
    }
    if (url === `https://api.github.com/repos/${physicalRepo}/compare/${master}...${head}?per_page=100`) return Response.json(diff);
    throw new Error('unexpected isolated GitHub request');
  });
  try {
    const rejected = await update({ result: { ship_candidate: candidate } });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(409);
    expect(rejected.body.code).toBe('canvas_diff_unverified');
    diff.files = [{ filename: 'scripts/ensureCodingSkillsSource.sh', status: 'added' }];
    pull.base.ref = 'main';
    const wrongBase = await update({ result: { ship_candidate: candidate } });
    expect(wrongBase.status).toBe(409);
    pull.base.ref = 'master';
    const accepted = await update({ result: { ship_candidate: candidate } });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const { rows: [saved] } = await holder.pool.query('SELECT result FROM tasks WHERE id=$1', [task.id]);
    expect(saved.result.ship_candidate).toEqual(candidate);
  } finally {
    fetch.mockRestore();
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }

  for (const overrides of [
    { map_scope_hint: [scope, node] },
    { map_scope_hint: [scope, scope] },
    { payload: { ...payload, headed_manual: false } },
    { payload: { ...payload, base_sha: base } },
    { payload: { ...payload, base_ref: 'refs/heads/main' } },
    { repo_hint: 'other/zenithjoy-toonflow' },
  ]) {
    const response = await http.post('/api/brain' + taskPath()).set('X-Internal-Token', token).send(body(overrides));
    expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
  }
});

it('真实按基线的 map/radius 读固定路径、源码、图边和 Bun 绑定；错误输入保持拒绝', async () => {
  await holder.pool.query("UPDATE fact_snapshot_headers SET scanned_at=NOW()-interval '30 days' WHERE repo=$1", [registry]);
  const radius = await post(radiusPath, radiusBody({
    scope: registry, manifest_digest: slice.manifest_digest, projection_digest: slice.projection_digest,
  }), 200);
  expect(radius).toMatchObject({
    freshness: { status: 'fresh', mapper_revision: base },
    fact_revisions: { [physicalRepo]: base },
    affected_nodes: [{ capability_id: node }],
    required_assertions: [{
      journey_step_link_id: slice.assertion_cell_id, assertion_revision: 1,
      covers_capability_ids: [node], command: `bun test ${assertionPath} --test-name-pattern=groups`,
    }],
  });
  for (const [changes, status, code] of [
    [{ base_revision: 'b'.repeat(40) }, 409, 'canvas_source_revision_mismatch'],
    [{ scope: 'zenithjoy-workspace' }, 409, 'map_repo_scope_unbound'],
    [{ repo: 'unknown/repo', scope: registry }, 409, 'map_repo_scope_unbound'],
    [{ manifest_digest: 'b'.repeat(64) }, 409, 'canvas_source_digest_mismatch'],
    [{ projection_digest: 'b'.repeat(64) }, 409, 'canvas_source_digest_mismatch'],
    [{ changed_files: [], capability_ids: [] }, 400, 'map_radius_input_invalid'],
    [{ capability_ids: ['video_editing'] }, 400, 'map_radius_input_invalid'],
    [{ capability_ids: [node], changed_files: ['tests/regression/free.js'] }, 409, 'impact_anchor_missing'],
    [{ capability_ids: [node], changed_files: ['packages/nodes/mashupNode/src/../src/mashupBatch.ts'] }, 409, 'impact_anchor_missing'],
    [{ changed_files: [assertionPath] }, 409, 'impact_anchor_missing'],
    [{ head_revision: base }, 409, 'canvas_diff_files_mismatch'],
  ]) expect((await post(radiusPath, radiusBody(changes), status)).code).toBe(code);
});

it('正式合同写入和 diff 复算均使用任务持久路由和固定仓库的真实 diff 边界', async () => {
  contract = await post(submissionPath(), contractBody(), 201);
  expect(contract).toMatchObject({
    repo: physicalRepo, base_revision: base, manifest_digest: slice.manifest_digest,
    projection_digest: slice.projection_digest,
    contract_body: { required_assertions: [{ journey_step_link_id: slice.assertion_cell_id }] },
  });
  expect((await post(submissionPath(), contractBody(), 200)).id).toBe(contract.id);
  for (const change of [
    { repo: 'cecelia' }, { repo: 'other/' + registry }, { base_revision: 'a'.repeat(40) },
    { affected_capabilities: [{ capability_id: 'video_editing' }] },
  ]) expect((await post(submissionPath(), contractBody(change), 409)).reason).toBe('canvas_source_route_mismatch');
  await post(submissionPath(), contractBody({ affected_capabilities: [] }), 400);
  expect((await post(radiusPath, radiusBody({ head_revision: comparisons.in_scope.head }), 200)).changed_files).toEqual([implPath]);
  for (const [head, status, code] of [
    [comparisons.mixed.head, 409, 'impact_anchor_missing'],
    [comparisons.renamed.head, 409, 'impact_anchor_missing'],
    [comparisons.two_allowed.head, 409, 'canvas_diff_files_mismatch'],
    ['c'.repeat(40), 503, 'canvas_diff_git_unavailable'],
  ]) expect((await post(radiusPath, radiusBody({
    head_revision: head, ...(head === comparisons.renamed.head ? { changed_files: [] } : {}),
  }), status)).code).toBe(code);
  const diffPath = submissionPath() + '/diff-evaluate';
  expect((await post(diffPath, {
    head_revision: comparisons.in_scope.head, changed_files: [implPath], repo: registry,
  }, 200)).gate).toBe('pass');
  await post(diffPath, { head_revision: comparisons.mixed.head, changed_files: [implPath] }, 503);
  await post(diffPath, { head_revision: comparisons.renamed.head, changed_files: [] }, 503);
  await post(diffPath, { head_revision: comparisons.two_allowed.head, changed_files: [implPath] }, 503);
  await post(diffPath, { head_revision: 'c'.repeat(40), changed_files: [implPath] }, 503);
  await post(diffPath, { head_revision: base, changed_files: [implPath] }, 503);
  expect((await post(diffPath, {
    head_revision: comparisons.in_scope.head, changed_files: [implPath], repo: 'cecelia',
  }, 503)).reason).toBe('canvas_source_route_mismatch');

  await seedActiveF1(holder.pool);
  const existing = await post(taskPath(), projectTaskBody({
    repo_hint: 'perfectuser21/cecelia', map_scope_hint: ['F1'],
    payload: { ...projectTaskBody().payload, base_sha: 'a'.repeat(40) },
  }), 201);
  expect(existing.payload.repo).toBe('cecelia');
  expect((await post(`/tasks/${existing.id}/impact-contract`, contractBody(), 409)).reason).toBe('canvas_source_route_mismatch');
  await http.patch(`/api/brain/engine-status/tasks/${existing.id}`).send({ status: 'in_progress' }).expect(200);
});

it('既有 video_editing 查询不会把 Canvas 布置的断言变成旧范围的必跑回归', async () => {
  await seedActiveF1(holder.pool, 'legacy-canvas-check', 'video_editing');
  await holder.pool.query(
    "UPDATE map_projection_runs SET fact_revisions=$1 WHERE scope_key='legacy-canvas-check'",
    [{ 'legacy-canvas-check': base }],
  );
  const legacy = await post(radiusPath, {
    repo: 'legacy-canvas-check', base_revision: base, changed_files: [], capability_ids: ['video_editing'],
  }, 200);
  expect(legacy.affected_nodes.map(item => item.capability_id)).toEqual(['video_editing']);
  expect(legacy.required_assertions).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ journey_step_link_id: slice.assertion_cell_id }),
  ]));
});

it('两个 PATCH 入口只在固定来源有效时自动认领并启动，撤销后保持 queued', async () => {
  const endpoint = (id, engine) => `/${engine ? 'engine-status/' : ''}tasks/${id}`;
  async function patchStatus(path) {
    const result = await http.patch('/api/brain' + path).set('X-Internal-Token', token)
      .set('X-Session-Id', 'canvas-start-regression').send({ status: 'in_progress' });
    observations.push({ method: 'PATCH', path, status: result.status, body: result.body });
    return result;
  }
  const readback = async id => (await holder.pool.query(
    'SELECT status, executor_kind, claimed_by, claimed_at, started_at FROM tasks WHERE id=$1', [id],
  )).rows[0];
  for (const engine of [false, true]) {
    const task = await post(taskPath(), projectTaskBody(), 201);
    expect((await patchStatus(endpoint(task.id, engine))).status).toBe(200);
    expect(await readback(task.id)).toMatchObject({
      status: 'in_progress', executor_kind: 'headed-session', claimed_by: 'session:canvas-start-regression',
      claimed_at: expect.any(Date), started_at: expect.any(Date),
    });
  }

  const queued = await Promise.all([false, true].map(() => post(taskPath(), projectTaskBody(), 201)));
  const activity = (await holder.pool.query(
    "UPDATE activities SET status='deprecated' WHERE id=(SELECT activity_id FROM workflow_activity_refs WHERE id=$1) RETURNING id",
    [slice.activity_ref_id],
  )).rows[0].id;
  try {
    const responses = await Promise.all(queued.map(({ id }, index) => patchStatus(endpoint(id, index === 1))));
    expect(responses.map(response => response.status)).toEqual([409, 409]);
    for (const response of responses) expect(response.body.error).toBe('canvas_source_slice_unavailable');
    for (const { id } of queued) expect(await readback(id)).toMatchObject({
      status: 'queued', claimed_by: null, claimed_at: null, started_at: null,
    });
  } finally {
    await holder.pool.query("UPDATE activities SET status='planned' WHERE id=$1", [activity]);
  }
});

it('无头派发和通用状态动作不能启动 Canvas，legacy bridge 接管也须读固定证据', async () => {
  const task = await post(taskPath(), projectTaskBody({ priority: 'P0' }), 201);
  const { rows: [state] } = await holder.pool.query('SELECT row_version FROM tasks WHERE id=$1', [task.id]);
  const readback = async () => (await holder.pool.query(
    'SELECT status, claimed_by, claimed_at, started_at FROM tasks WHERE id=$1', [task.id],
  )).rows[0];
  const queued = { status: 'queued', claimed_by: null, claimed_at: null, started_at: null };
  const attempts = [
    [`/engine-status/tasks/${task.id}/dispatch`, {}, 409],
    ['/action/update-task', { task_id: task.id, status: 'in_progress' }, 400],
    ['/action/update-task', { task_id: task.id, status: 'in_progress' }, 400],
    ['/action/batch-update-tasks', {
      filter: { project_id: projectId, status: 'queued', priority: 'P0' },
      update: { status: 'in_progress' },
    }, 400],
  ];
  for (const [path, body, status] of attempts) {
    expect((await post(path, body, status)).error).toBe('agent_repo_unsupported');
    expect(await readback()).toEqual(queued);
  }

  await holder.pool.query("UPDATE tasks SET executor_kind='bridge' WHERE id=$1", [task.id]);
  const activity = (await holder.pool.query(
    "UPDATE activities SET status='deprecated' WHERE id=(SELECT activity_id FROM workflow_activity_refs WHERE id=$1) RETURNING id",
    [slice.activity_ref_id],
  )).rows[0].id;
  try {
    const sessionId = 'canvas-takeover-regression';
    const response = await http.post(`/api/brain/engine-status/tasks/${task.id}/headed-takeover`)
      .set('X-Internal-Token', token).set('X-Session-Id', sessionId).send({
        sessionId, requestId: randomUUID(), expectedRowVersion: state.row_version,
        expectedExecutorKind: 'bridge', expectedCurrentRunId: null,
      });
    observations.push({ path: '/headed-takeover', status: response.status, body: response.body });
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('canvas_source_slice_unavailable');
    expect(await readback()).toEqual(queued);
  } finally {
    await holder.pool.query("UPDATE activities SET status='planned' WHERE id=$1", [activity]);
  }
});

function taskEntrypointFixtures() {
  return {
    http, db: holder.pool, token, launch: holder.launch,
    anchor: { journey_id: capabilityId, gp_id: workflowId, step_id: slice.step_id },
    record: (...items) => observations.push(...items),
    makeCanvasTask: extra => post(taskPath(), projectTaskBody({ payload: { ...projectTaskBody().payload, ...extra } }), 201),
    makeOrdinaryTask: extra => post(taskPath(), projectTaskBody({
      repo_hint: 'perfectuser21/cecelia', map_scope_hint: ['F1'],
      payload: { ...projectTaskBody().payload, base_sha: 'a'.repeat(40), ...extra },
    }), 201),
    claimCanvasTask: (id, claimer) => post(`/tasks/${id}/claim`, { claimer }, 200),
  };
}
it('dispatch-now 在锚合规时仍拒绝 Canvas，普通任务继续派发', async () => {
  await seedActiveF1(holder.pool);
  await verifyCanvasDispatchNow(taskEntrypointFixtures());
});

it('自动 HTTP 和队列回执拒绝 Canvas 有头任务并保持现有认领', async () => {
  await seedActiveF1(holder.pool);
  await verifyCanvasExecutionCallbacks(taskEntrypointFixtures());
});

it('持久化证据残缺后拒绝新建、影响合同和登记重放', async () => {
  const queued = await post(taskPath(), projectTaskBody(), 201);
  const claimPath = `/tasks/${queued.id}/claim`;
  expect((await post(claimPath, {
    claimer: 'isolated-canvas-headless', executor_kind: 'external-worker',
  }, 409)).error).toBe('agent_repo_unsupported');
  await holder.pool.query(
    "UPDATE activities SET status='deprecated' WHERE id=(SELECT activity_id FROM workflow_activity_refs WHERE id=$1)",
    [slice.activity_ref_id],
  );
  expect((await post(radiusPath, radiusBody(), 409)).code).toBe('canvas_source_slice_unavailable');
  await holder.pool.query(
    "UPDATE activities SET status='planned' WHERE id=(SELECT activity_id FROM workflow_activity_refs WHERE id=$1)",
    [slice.activity_ref_id],
  );
  await withoutCanvasGraphEdge(holder.pool, registry, assertionPath, async () => {
    expect((await post(radiusPath, radiusBody(), 409)).code).toBe('canvas_source_slice_unavailable');
    expect((await post(submissionPath(), contractBody(), 409)).reason).toBe('canvas_source_slice_unavailable');
    expect((await post(taskPath(), projectTaskBody(), 500)).details).toBe('canvas_source_slice_unavailable');
    expect((await post(regPath, registration, 409)).error.code).toBe('canvas_source_slice_unavailable');
    expect((await post(claimPath, { claimer: 'isolation-denied' }, 409)).error).toBe('canvas_source_slice_unavailable');
  });
});
it("共享素材准入拒绝自行声明目录范围", async () => {
  const result = await http.post("/api/brain/implementation-ci/canvas-shared-assets/source")
    .set("X-Internal-Token", token)
    .send({ policy_digest: "0".repeat(64), path_prefixes: ["apps/"] });
  expect(result.status).toBe(409);
  expect(result.body.error.code).toBe('canvas_storage_policy_unavailable');
});

canvasStorageReviewCases({
  token, physicalRepo, registry, base, streamId, capabilityId, post, db: () => holder.pool, http: () => http,
  configure: storage => { holder.storage = storage; },
  configureScoped: (scope, fixture) => fixture ? holder.scopes.set(scope, fixture) : holder.scopes.delete(scope),
});
canvasSourceForwardCases({
  registry, physicalRepo, base, node, assertionPath, comparisons, radiusPath, regPath, registration, token,
  db: () => holder.pool, http: () => http, projectTaskBody, taskPath, contractBody, post,
  initialSlice: async () => slice ?? (await post(regPath, registration, 201)).slice,
  mutateGit: fn => { mutateResponse = fn; },
  record: (...items) => observations.push(...items),
});
