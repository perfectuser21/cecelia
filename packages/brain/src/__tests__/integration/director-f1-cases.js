import { randomUUID } from 'node:crypto';
import { decisions, exerciseDelivery } from './director-machine-cases.js';
import express from 'express';
import httpRequest from 'supertest';
import { registerTaskReadRoutes } from '../../routes/task-read-routes.js';
import { readLatestDispatchRoutingReceipt } from '../../lib/dispatch-receipt-authority.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';
import { claimDispatchCandidate } from '../../lib/project-dispatch.js';
import { expect, it, vi } from 'vitest';
import centralManifest from '../../../config/map-manifests/cecelia.v1.json';
import { submitManifestDraft, activateManifest } from '../../map/manifest-store.js';
import { runProjection } from '../../map/projector.js';
import { resolveF1Scope } from '../../workflow-foundation/director-f1.js';
import { projectMapManifest } from '../../lib/map-projection-store.js';
import { hasScopedManagedCodingAuthority } from '../../lib/managed-project-dispatch.js';
import { createCodingMergeGateRouter } from '../../routes/coding-merge-gate.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import * as f1Source from '../../f1-authority-source/source.js';
import { implementationImpactDatabase } from '../fixtures/implementation-impact-db.js';

const cases = [
  {
    "request": {
      "kind": "coding",
      "request_id": "9c3e7554-d1c3-4d29-ba9b-fa618ab91720",
      "area_id": "bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358",
      "project_id": "b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1",
      "title": "test(director): 验证无精确授权的 F1 请求保留串行",
      "goal": "调用正式 Director 入口的路由构造函数，验证缺少精确授权时，宽泛 F1 请求保持串行，不能获得冻结的并发资格。仅新增服务端在本请求冻结清单中指定的一个测试文件，接入已有必需检查。使用独立工作区、原任务执行权和正式 PR，遵守既有单次发布保护。不改业务实现、版本、配置或其他文件，不另派任务。",
      "depends_on": []
    },
    "server_exact_path": "scripts/ci/__tests__/basic-director-f1-serial.test.mjs"
  },
  {
    "request": {
      "kind": "coding",
      "request_id": "48a5c338-3e17-495a-b815-48cc3064a71b",
      "area_id": "bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358",
      "project_id": "b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1",
      "title": "test(map): 验证 F1 验收清单逐文件唯一归属",
      "goal": "调用正式地图路径归属函数，验证两份验收清单中的文件分别唯一属于 F1，同时确认更具体的非 F1 路径不会被宽泛 F1 误收。仅新增服务端在本请求冻结清单中指定的一个测试文件，接入已有必需检查。使用独立工作区、原任务执行权和正式 PR，遵守既有单次发布保护。不改业务实现、版本、配置或其他文件，不另派任务。",
      "depends_on": []
    },
    "server_exact_path": "scripts/ci/__tests__/basic-director-f1-ownership.test.mjs"
  }
];
export const reservedRequestId = cases[0].request.request_id;
const { area_id, project_id } = cases[0].request;
const grant = { area_id, project_id, coding: { map_node: 'F1' }, expires_at: '2099-01-01T00:00:00Z' };
const repo = 'perfectuser21/cecelia';

async function projectF1(fixture, revision, path, manifest = centralManifest) {
  const { db } = fixture;
  const scopeKey = 'cecelia';
  const sourceDecisionId = manifest.source_decision_id;
  await db.query(`UPDATE map_scope_repositories SET adapter_config=$1
    WHERE scope_key='cecelia' AND repo='cecelia'`, [{ aliases: [repo], path }]);
  await db.query(`INSERT INTO decisions(id,category,topic,decision,status)
    VALUES($1,'feature','map','隔离投影','active')`, [sourceDecisionId]);
  const { id } = await submitManifestDraft({ scopeKey, manifest, sourceDecisionId }, { db });
  const { projection } = await activateManifest({ scopeKey, manifestId: id }, {
    db, projector: ({ client, manifestVersion: m }) => runProjection({ client, manifestId: id,
      manifestDigest: m.digest, scopeKey, manifest: m.manifest, factRevisions: { cecelia: revision } }),
  });
  const capabilities = await db.query("SELECT node_key FROM map_projection_nodes WHERE run_id=$1 AND node_type='capability'", [projection.runId]);
  expect(capabilities.rows).toHaveLength(11);
  return projection.runId;
}

it('两条 F1 请求分别绑定唯一文件，拒绝变更意图、缺证、重叠和中央别名冲突', async () => {
  const fixture = await implementationImpactDatabase();
  const { db } = fixture;
  try {
    const run = await projectF1(fixture, 'a'.repeat(40));
    for (const { request, server_exact_path } of cases) {
      expect(await resolveF1Scope(db, request, grant)).toMatchObject({
        status: 'frozen', map_node: 'F1', projection_run_id: run, exact_paths: [server_exact_path],
      });
      for (const key of Object.keys(request)) {
        expect(await resolveF1Scope(db, { ...request, [key]: 'changed' }, grant)).toBeNull();
      }
      expect(await resolveF1Scope(db, { ...request, exact_paths: [server_exact_path] }, grant)).toBeNull();
    }
    const { request } = cases[0];
    const resolve = (patch = {}) => resolveF1Scope(db, request, { ...grant, ...patch });
    for (const patch of [{ area_id: project_id }, { project_id: area_id }, { expires_at: '2000-01-01T00:00:00Z' },
      { coding: { map_node: 'F2' } }, { coding: { map_node: 'F1', request_map_nodes: { [request.request_id]: 'F2' } } }]) {
      expect(await resolve(patch)).toBeNull();
    }
    await db.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
      VALUES('other','other','legacy-ledger-v1',$1)`, [{ aliases: [repo] }]);
    expect(await resolve()).toBeNull();
    await db.query("UPDATE map_scope_repositories SET adapter_config=$1 WHERE scope_key='other'",
      [{ aliases: [`https://github.com/${repo}`] }]);
    expect(await resolve()).toBeNull();
    await db.query("DELETE FROM map_scope_repositories WHERE scope_key='other'");
    for (const config of [{}, { aliases: ['other/cecelia'] }, { aliases: [repo], source_repo: repo }]) {
      await db.query("UPDATE map_scope_repositories SET adapter_config=$1 WHERE repo='cecelia'", [config]);
      expect(await resolve()).toBeNull();
    }
    await db.query("UPDATE map_scope_repositories SET adapter_config=$1 WHERE repo='cecelia'", [{ aliases: [repo] }]);
    expect(await resolve()).toBeTruthy();
    await db.query("UPDATE map_projection_nodes SET attributes='{}' WHERE run_id=$1 AND node_key='F2'", [run]);
    expect(await resolve()).toBeNull();
    await db.query("DELETE FROM map_projection_nodes WHERE run_id=$1 AND node_key='F2'", [run]);
    expect(await resolve()).toBeNull();
  } finally {
    await fixture.close();
  }
});

it.each([
  { path_prefixes: ['scripts/'] },
  { path_prefixes: ['scripts/ci/'] },
  { exact_paths: [cases[0].server_exact_path] },
])('活动清单和投影一致时仍拒绝其他能力的同级或更具体归属 %j', async conflict => {
  const fixture = await implementationImpactDatabase();
  try {
    const manifest = structuredClone(centralManifest);
    Object.assign(manifest.capabilities.find(cap => cap.key === 'F2'), conflict);
    await projectF1(fixture, 'a'.repeat(40), undefined, manifest);
    expect(await resolveF1Scope(fixture.db, cases[0].request, grant)).toBeNull();
    if (conflict.exact_paths) {
      expect((await resolveF1Scope(fixture.db, cases[1].request, grant))?.exact_paths).toEqual([cases[1].server_exact_path]);
    }
  } finally {
    await fixture.close();
  }
});

export async function verifyF1Dispatch(fixture, repository, enableManagedCodingDispatch) {
  const { pool, env } = fixture;
  await pool.query("INSERT INTO areas(id,name) VALUES($1,'隔离部门')", [area_id]);
  await pool.query("INSERT INTO projects(id,name,area_id) VALUES($1,'隔离项目',$2)", [project_id, area_id]);
  const run = await projectF1(fixture, repository.head, repository.path);
  await pool.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES('cecelia-kr','cecelia-kr-source','legacy-ledger-v1',$1)`, [{ source_repo: repo }]);
  await enableManagedCodingDispatch(pool);
  env.DIRECTOR_INTAKE_WRITE = '1';
  env.DIRECTOR_PROJECT_ROUTES = JSON.stringify([{ ...grant, workflows: [] }]);
  vi.stubEnv('DIRECTOR_INTAKE_WRITE', env.DIRECTOR_INTAKE_WRITE);
  vi.stubEnv('DIRECTOR_PROJECT_ROUTES', env.DIRECTOR_PROJECT_ROUTES);
  const send = async body => (await fixture.request('/workflow-foundation/director/requests', body)).body;
  const ids = [];
  for (const { request, server_exact_path } of cases) {
    expect(await send({ ...request, exact_paths: [server_exact_path] })).toMatchObject({ error: 'director_input_invalid' });
    expect(await send({ ...request, goal: '改变意图' })).toMatchObject({ outcome: 'unavailable' });
    const result = await send(request);
    expect(result).toMatchObject({ outcome: 'queued' });
    ids.push(result.task_id);
    expect(await send(request)).toMatchObject({ outcome: 'duplicate', task_id: result.task_id });
    expect(await send({ ...request, goal: '改变意图' })).toMatchObject({ reason: 'request_conflict' });
    const { rows: [row] } = await pool.query(`SELECT t.payload,r.evidence FROM tasks t JOIN work_routing_receipts r
      ON r.task_id=t.id AND r.id::text=t.payload->>'routing_receipt_id' WHERE t.id=$1`, [result.task_id]);
    expect(row.payload).toMatchObject({ map_scope: ['F1'], base_repo: repo, base_sha: repository.head,
      director_coding_scope: { status: 'frozen', exact_paths: [server_exact_path], projection_run_id: run } });
    expect(row.evidence.director_coding_scope).toEqual(row.payload.director_coding_scope);
  }
  const select = () => selectNextDispatchableTask(null, []);
  const claim = async task => (await claimDispatchCandidate(pool, task, 'fixture-worker')).rowCount;
  const first = await select();
  expect(ids).toContain(first?.id);
  const other = ids.find(id => id !== first.id);
  await pool.query('UPDATE tasks SET project_id=NULL WHERE id=$1', [first.id]);
  expect(await selectNextDispatchableTask(null, [other])).toBeFalsy();
  expect(await claim({ ...first, project_id: null })).toBe(0);
  await pool.query('UPDATE tasks SET project_id=$2 WHERE id=$1', [first.id, project_id]);
  for (const patch of [{ director_coding_scope: null }, { routing_receipt_id: null },
    { director_request_hash: 'a'.repeat(64) }, { base_repo: 'other/cecelia' }]) {
    const payload = { ...first.payload, ...patch };
    await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1', [first.id, payload]);
    expect(await selectNextDispatchableTask(null, [other])).toBeFalsy();
    expect(await claim({ ...first, payload })).toBe(0);
  }
  await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1', [first.id, first.payload]);
  expect(await Promise.all([claim(first), claim(first)]).then(rows => rows.sort())).toEqual([0, 1]);
  expect(await claim(first)).toBe(0);
  const second = await select();
  expect(second?.id).toBe(other);
  expect(second.payload.branch).not.toBe(first.payload.branch);
  const denied = async () => {
    expect(await select()).toBeFalsy();
    expect(await claim(second)).toBe(0);
    expect((await pool.query('SELECT claimed_by FROM tasks WHERE id=$1', [second.id])).rows[0].claimed_by).toBeNull();
  };
  vi.stubEnv('DIRECTOR_PROJECT_ROUTES', '[]');
  await denied();
  vi.stubEnv('DIRECTOR_PROJECT_ROUTES', env.DIRECTOR_PROJECT_ROUTES);
  await pool.query('INSERT INTO task_dependencies(from_task_id,to_task_id) VALUES($1,$2)', [second.id, first.id]);
  await denied();
  await pool.query('DELETE FROM task_dependencies WHERE from_task_id=$1', [second.id]);
  for (const task of [first, second]) {
    await pool.query("UPDATE tasks SET description='目标已漂移' WHERE id=$1", [task.id]);
    await denied();
    await pool.query('UPDATE tasks SET description=$2 WHERE id=$1', [task.id, task.description]);
  }
  const frozen = first.payload.director_coding_scope;
  for (const patch of [{ branch: second.payload.branch }, { director_coding_scope: { ...frozen, status: 'serial' } },
    { director_coding_scope: { ...frozen, exact_paths: second.payload.director_coding_scope.exact_paths } }]) {
    await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1', [first.id, { ...first.payload, ...patch }]);
    await denied();
  }
  await pool.query('UPDATE tasks SET payload=$2 WHERE id=$1', [first.id, first.payload]);
  const { rows: [projection] } = await pool.query('SELECT projection_digest FROM map_projection_runs WHERE id=$1', [run]);
  await pool.query('UPDATE map_projection_runs SET projection_digest=$2 WHERE id=$1', [run, 'c'.repeat(64)]);
  await denied();
  await pool.query('UPDATE map_projection_runs SET projection_digest=$2 WHERE id=$1', [run, projection.projection_digest]);
  await pool.query("UPDATE execution_grants SET state='revoked'");
  await denied();
  await pool.query("UPDATE execution_grants SET state='active'");
  await pool.query("UPDATE map_scope_repositories SET adapter_config='{}' WHERE repo='cecelia'");
  await denied();
  await pool.query("UPDATE map_scope_repositories SET adapter_config=$1 WHERE repo='cecelia'", [{ aliases: [repo], path: repository.path }]);
  expect(await claim(second)).toBe(1);
  const claimed = await pool.query("SELECT id FROM tasks WHERE project_id=$1 AND claimed_by='fixture-worker'", [project_id]);
  expect(claimed.rows.map(row => row.id).sort()).toEqual(ids.sort());
}

export async function verifyAutomaticF1Dispatch(fixture, repository, enableManagedCodingDispatch) {
  const { pool, env } = fixture;
  await pool.query("INSERT INTO areas(id,name) VALUES($1,'隔离部门')", [area_id]);
  await pool.query("INSERT INTO projects(id,name,area_id) VALUES($1,'隔离项目',$2)", [project_id, area_id]);
  const initialManifest = structuredClone(centralManifest);
  const initialF1 = initialManifest.capabilities.find(cap => cap.key === 'F1');
  initialF1.exact_paths = initialF1.exact_paths.filter(path => !['docs/current/CI_PIPELINE.md', '.github/workflows/pstack-original-task.yml'].includes(path));
  await projectF1(fixture, repository.head, repository.path, initialManifest);
  await pool.query('ALTER TABLE decisions ADD COLUMN IF NOT EXISTS made_by text, ADD COLUMN IF NOT EXISTS author text');
  for (const {id,author,topic,decision,reason} of decisions) {
    await pool.query("INSERT INTO decisions(id,author,made_by,topic,decision,reason,status) VALUES($1,$2,'user',$3,$4,$5,'active')",[id,author,topic,decision,reason]);
  }
  const reproject = async revision => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows:[manifestVersion] } = await client.query("SELECT * FROM map_manifest_versions WHERE scope_key='cecelia' AND status='active'");
      const result = await projectMapManifest({client,manifestVersion,factRevisions:{cecelia:revision},
        loadAnchorProjection:async()=>({nodes:[],edges:[],fact_revisions:{}})});
      await client.query('COMMIT');
      return result.projection_run.id;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  await reproject('a'.repeat(40));
  await enableManagedCodingDispatch(pool);
  await pool.query(`ALTER TABLE execution_node_versions ADD COLUMN machine_registry_id uuid;
    ALTER TABLE execution_grants ADD COLUMN provenance text DEFAULT '';
    UPDATE execution_node_versions v SET machine_registry_id=n.machine_registry_id FROM execution_nodes n WHERE n.current_version_id=v.id`);
  env.DIRECTOR_INTAKE_WRITE = '1';
  env.DIRECTOR_PROJECT_ROUTES = JSON.stringify([{ ...grant, workflows: [] }]);
  vi.stubEnv('DIRECTOR_INTAKE_WRITE', env.DIRECTOR_INTAKE_WRITE);
  vi.stubEnv('DIRECTOR_PROJECT_ROUTES', env.DIRECTOR_PROJECT_ROUTES);
  const goals = [
    ['补充 CI 复合编辑事件的回归测试', '补充 CI 复合编辑事件的回归测试，覆盖同时修改目标分支与标题正文的场景。'],
    ['补充工作树每日回收开关异常值的回归测试', '补充工作树每日回收开关异常值的回归测试，在隔离夹具下验证 true、01 等异常值仍保留。'],
  ];
  const tasks = [];
  env.DIRECTOR_CODING_MODEL_BY_TYPE = JSON.stringify({test:'gpt-6.2-sol'});
  env.DIRECTOR_CODING_REASONING_BY_TYPE = JSON.stringify({test:'high'});
  for (const [title, goal] of goals) {
    const model=tasks.length?'gpt-6.1-terra':'gpt-6.1-sol';
    const request = { kind: 'coding', request_id: randomUUID(), area_id, project_id, title, goal, depends_on: [],
      model, reasoning_effort:'medium', coding_task_type:'test' };
    const result = (await fixture.request('/workflow-foundation/director/requests', request)).body;
    expect(result).toMatchObject({ outcome: 'queued' });
    const { rows: [task] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [result.task_id]);
    expect(task.payload.director_coding_scope.status).toBe('frozen');
    expect(task.payload).toMatchObject({model,reasoning_effort:'medium',coding_task_type:'test'});
    tasks.push(task);
  }
  expect(tasks.map(task => task.payload.director_coding_scope.domain)).toEqual(['ci_tests', 'worktree_tests']);
  expect(tasks[0].payload.branch).toMatch(/^cp-f1scope-v1-ci_tests-[a-f0-9]{16}$/);
  expect(tasks[1].payload.branch).toMatch(/^cp-f1scope-v1-worktree_tests-[a-f0-9]{16}$/);
  const [first, second] = tasks.map(task => task.payload.director_coding_scope.exact_paths);
  expect(first.length).toBeGreaterThan(0);
  expect(second.length).toBeGreaterThan(0);
  expect(first.filter(path => second.includes(path))).toEqual([]);
  const previousRun = tasks[0].payload.director_coding_scope.projection_run_id;
  const { rows:[sameNode] } = await pool.query("SELECT node_id,attributes FROM map_projection_nodes WHERE run_id=$1 AND node_key='F2'", [previousRun]);
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [previousRun,sameNode.node_id]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(false);
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [previousRun,sameNode.node_id,sameNode.attributes]);
  const newRun = await reproject('b'.repeat(40));
  expect(newRun).not.toBe(previousRun);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(true);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[1])).toBe(true);
  const { rows:[oldNode] } = await pool.query("SELECT node_id,attributes FROM map_projection_nodes WHERE run_id=$1 AND node_key='F1'", [previousRun]);
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [previousRun,oldNode.node_id]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(false);
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [previousRun,oldNode.node_id,oldNode.attributes]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(true);
  const { rows:[oldEdge] } = await pool.query('SELECT edge_id,attributes FROM map_projection_edges WHERE run_id=$1 LIMIT 1', [previousRun]);
  await pool.query("UPDATE map_projection_edges SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND edge_id=$2", [previousRun,oldEdge.edge_id]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(false);
  await pool.query('UPDATE map_projection_edges SET attributes=$3 WHERE run_id=$1 AND edge_id=$2', [previousRun,oldEdge.edge_id,oldEdge.attributes]);
  const { rows:[newNode] } = await pool.query("SELECT node_id,attributes FROM map_projection_nodes WHERE run_id=$1 AND node_key='F2'", [newRun]);
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [newRun,newNode.node_id]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(false);
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [newRun,newNode.node_id,newNode.attributes]);
  expect(await hasScopedManagedCodingAuthority(pool, tasks[0])).toBe(true);
  const candidate = await selectNextDispatchableTask(null, []);
  expect(tasks.map(task => task.id)).toContain(candidate.id);
  expect((await claimDispatchCandidate(pool, candidate, 'fixture-worker')).rowCount).toBe(1);
  const next = await selectNextDispatchableTask(null, []);
  expect(next.id).not.toBe(candidate.id);
  expect(tasks.map(task => task.id)).toContain(next.id);
  expect((await claimDispatchCandidate(pool, next, 'fixture-worker-2')).rowCount).toBe(1);
  const submit = async (title, goal, depends_on = []) => {
    const request = { kind:'coding', request_id:randomUUID(), area_id, project_id, title, goal, depends_on };
    const result = (await fixture.request('/workflow-foundation/director/requests', request)).body;
    expect(result.outcome, JSON.stringify(result)).toBe('queued');
    return (await pool.query('SELECT * FROM tasks WHERE id=$1', [result.task_id])).rows[0];
  };
  const conflicting = await submit('补充 CI 检查测试', '补充 CI 检查测试。');
  expect(conflicting.payload.director_coding_scope.domain).toBe('ci_tests');
  expect((await claimDispatchCandidate(pool, conflicting, 'fixture-worker-3')).rowCount).toBe(0);
  const unknown = await submit('核验系统', '核验未确定范围的功能。');
  expect(unknown.payload.director_coding_scope.status).toBe('serial');
  const multi = await submit('CI 检查', '补充 CI 测试。还要给工作树加测试。');
  expect(multi.payload.director_coding_scope.status).toBe('serial');
  const dependency = await submit('含依赖的 CI 检查', '补充 CI 测试。', [candidate.id]);
  expect(dependency.payload.director_coding_scope.status).toBe('serial');
  expect(tasks[0].payload.director_coding_scope.exact_paths).not.toContain('.github/workflows/ci.yml');
  const latest = await readLatestDispatchRoutingReceipt(pool, {...candidate, payload:{}}, {lock:true});
  expect(latest.id).toBe(candidate.payload.routing_receipt_id);
  expect(latest.evidence.director_coding_scope).toEqual(candidate.payload.director_coding_scope);
  const run = randomUUID();
  await pool.query(`UPDATE tasks SET status='in_progress', payload=jsonb_set(payload,'{current_run_id}',to_jsonb($2::text)) WHERE id=$1`, [candidate.id, run]);
  const app = express(), routes = express.Router();
  registerTaskReadRoutes(routes, pool);
  app.use('/tasks', routes);
  const read = () => httpRequest(app).get(`/tasks/${candidate.id}`).query({director_scope_run:run});
  const verified = await read();
  expect(verified.status).toBe(200);
  expect(verified.body.director_scope_authority.scope).toEqual(candidate.payload.director_coding_scope);
  await pool.query('CREATE TABLE IF NOT EXISTS harness_impact_contracts(task_id uuid,status text,contract_body jsonb)');
  const candidateHead = 'a'.repeat(40), candidateBase = 'b'.repeat(40), candidateUrl = `https://github.com/${repo}/pull/41`;
  const receipt = codingReceipt(candidate.id), actor = 'fixture-worker';
  receipt.coding_pathway_selection.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  receipt.coding_pathway_selection.actor = actor;
  receipt.ship_candidate = {schema_version:1,task_id:candidate.id,stage:'candidate',actor,repo,pr_number:41,
    head_sha:candidateHead,pr_url:candidateUrl,pr_state:'OPEN',merged:false,
    evidence:receipt.coding_pathway_verification.evidence.map(item=>({path:item.ref,sha256:item.sha256}))};
  Object.assign(receipt.coding_pathway_verification,{actor,pr_url:candidateUrl,head_sha:candidateHead,
    source_revision:receipt.coding_pathway_selection.source_revision});
  await pool.query('UPDATE tasks SET result=$2,claimed_by=$3 WHERE id=$1', [candidate.id,receipt,actor]);
  vi.spyOn(f1Source,'readF1Registry').mockResolvedValue({registry_sha256:'8'.repeat(64)});
  vi.spyOn(f1Source,'readF1AuthorityForTask').mockResolvedValue({schema_version:'f1-authority/v1',digest:'9'.repeat(64)});
  let changedFiles = [candidate.payload.director_coding_scope.exact_paths[0]];
  const gate = express().use(express.json(), createCodingMergeGateRouter({pool,verifyPull:async()=>true,
    readCandidateImpact:async()=>({required:true,provenance:{kind:'github_pr_files',repo,pr:41,
      head_revision:candidateHead,base_revision:candidateBase,changed_files:changedFiles}})}));
  const checkGate = () => httpRequest(gate).get('/candidate/authority').query({repo,pr:41,head:candidateHead,base:candidateBase})
    .set('Authorization',`Bearer ${process.env.CECELIA_INTERNAL_TOKEN}`);
  const deniedGate = async code => {
    const response = await checkGate();
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.code).toBe(code);
  };
  const gateAllowed = await checkGate();
  expect(gateAllowed.status, JSON.stringify(gateAllowed.body)).toBe(200);
  changedFiles = ['outside'];
  await deniedGate('DIRECTOR_F1_SCOPE_VIOLATION');
  changedFiles = [candidate.payload.director_coding_scope.exact_paths[0]];
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [previousRun,oldNode.node_id]);
  await deniedGate('DIRECTOR_F1_SCOPE_UNAVAILABLE');
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [previousRun,oldNode.node_id,oldNode.attributes]);
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [newRun,newNode.node_id]);
  await deniedGate('DIRECTOR_F1_SCOPE_UNAVAILABLE');
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [newRun,newNode.node_id,newNode.attributes]);
  await pool.query("UPDATE execution_grants SET state='revoked'");
  await deniedGate('DIRECTOR_F1_SCOPE_UNAVAILABLE');
  await pool.query("UPDATE execution_grants SET state='active'");
  expect((await checkGate()).status).toBe(200);
  await pool.query(`UPDATE tasks SET payload=payload-'director_coding_scope' WHERE id=$1`, [candidate.id]);
  expect((await read()).status).toBe(409);
  await pool.query(`UPDATE tasks SET payload=jsonb_set(payload,'{director_coding_scope}',$2::jsonb) WHERE id=$1`,
    [candidate.id, candidate.payload.director_coding_scope]);
  await pool.query(`UPDATE tasks SET payload=jsonb_set(payload,'{branch}',to_jsonb('cp-ordinary'::text)) WHERE id=$1`, [candidate.id]);
  expect((await read()).status).toBe(409);
  await pool.query(`UPDATE tasks SET payload=jsonb_set(payload,'{branch}',to_jsonb($2::text)) WHERE id=$1`, [candidate.id, candidate.payload.branch]);
  await pool.query("UPDATE map_projection_runs SET projector_version='unknown' WHERE id=$1", [previousRun]);
  expect((await read()).status).toBe(409);
  await pool.query("UPDATE map_projection_runs SET projector_version='map-projector-v2-brain-bindings' WHERE id=$1", [previousRun]);
  expect((await read()).status).toBe(200);
  await pool.query("UPDATE execution_grants SET state='revoked'");
  expect((await read()).status).toBe(409);
  await pool.query("UPDATE execution_grants SET state='active'");
  expect((await read()).status).toBe(200);
  const {rows:[oldRun]} = await pool.query('SELECT activated_at FROM map_projection_runs WHERE id=$1', [previousRun]);
  await pool.query("UPDATE map_projection_runs SET status='failed',activated_at=NULL,error='{}' WHERE id=$1", [previousRun]);
  expect((await read()).status).toBe(409);
  await pool.query("UPDATE map_projection_runs SET status='superseded',activated_at=$2,error=NULL WHERE id=$1", [previousRun,oldRun.activated_at]);
  expect((await read()).status).toBe(200);
  const changedManifest = structuredClone(centralManifest);
  const draft = await submitManifestDraft({scopeKey:'cecelia',manifest:changedManifest,
    sourceDecisionId:changedManifest.source_decision_id}, {db:fixture.db});
  await activateManifest({scopeKey:'cecelia',manifestId:draft.id}, {db:fixture.db,
    projector:({client,manifestVersion}) => projectMapManifest({client,manifestVersion,mode:'activation',
      factRevisions:{cecelia:'c'.repeat(40)},loadAnchorProjection:async()=>({nodes:[],edges:[],fact_revisions:{}})})});
  expect((await read()).status).toBe(200);
  expect((await checkGate()).status).toBe(200);
  await pool.query("UPDATE tasks SET executor_kind='external-worker',result=jsonb_set(result,'{ship_candidate,current_run_id}',to_jsonb($2::text)) WHERE id=$1",[candidate.id,run]);
  const machineTask = (await pool.query('SELECT * FROM tasks WHERE id=$1',[candidate.id])).rows[0];
  const coding_launch={schema_version:'fleet-coding-start/v1',status:'accepted',task_id:candidate.id,run_id:run,repo,branch:machineTask.payload.branch,machine_id:'us-mac-m4',account_id:'team6'};
  await pool.query("INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,$2,'running',$3)",[candidate.id,run,{coding_launch}]);
  const {machineAuthority}=await import('../../lib/director-machine-authority.js');
  expect(await machineAuthority(pool,machineTask,env)).toMatchObject({task_id:candidate.id,map_node:'F1'});
  const completionDb=await pool.connect(),revokeDb=await pool.connect();
  try {
    await completionDb.query('BEGIN');await revokeDb.query('BEGIN');
    await revokeDb.query("SELECT pg_advisory_xact_lock(hashtextextended('harness_attempt_machine:'||$1::text,0))",['us-mac-m4']);
    await completionDb.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0))",[candidate.id]);
    await completionDb.query("SET LOCAL lock_timeout='1s'");
    await expect(machineAuthority(completionDb,machineTask,env)).rejects.toMatchObject({code:'DIRECTOR_MACHINE_AUTHORITY_BUSY'});
    const {managedDeliveryEventType}=await import('../../lib/verified-merge-reconciliation.js');
    expect(managedDeliveryEventType({code:'DIRECTOR_MACHINE_AUTHORITY_BUSY'})).toBe('managed_delivery_deferred');
    await completionDb.query('ROLLBACK');
    await completionDb.query('BEGIN');
    const stopped=await completionDb.query("SELECT pg_try_advisory_xact_lock_shared(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired",[candidate.id]);
    expect(stopped.rows[0].acquired).toBe(true);
    await completionDb.query('ROLLBACK');await revokeDb.query('ROLLBACK');
    await completionDb.query('BEGIN');await revokeDb.query('BEGIN');
    expect(await machineAuthority(completionDb,machineTask,env)).toBeTruthy();
    expect(await machineAuthority(completionDb,machineTask,env)).toBeTruthy();
    const locked=await revokeDb.query("SELECT pg_try_advisory_xact_lock(hashtextextended('harness_attempt_machine:'||$1::text,0)) AS acquired",['us-mac-m4']);
    expect(locked.rows[0].acquired).toBe(false);
    const {rows:[executionGrant]}=await revokeDb.query("SELECT id FROM execution_grants WHERE surface='harness' AND account_id='team6' AND state='active' LIMIT 1");
    const {revokeGrant}=await import('../../execution-directory/store.js');
    const revoking=revokeGrant({pool,grantId:executionGrant.id});
    await completionDb.query('COMMIT');
    await revoking;
    expect((await revokeDb.query('SELECT state FROM execution_grants WHERE id=$1',[executionGrant.id])).rows[0].state).toBe('revoked');
    await revokeDb.query('ROLLBACK');
    expect(await machineAuthority(pool,machineTask,env)).toBeNull();
    await pool.query("UPDATE execution_grants SET state='active' WHERE id=$1",[executionGrant.id]);
  } finally { completionDb.release();revokeDb.release(); }
  await pool.query("UPDATE decisions SET status='revoked' WHERE id=$1",[decisions[0].id]);
  expect(await machineAuthority(pool,machineTask,env)).toBeNull();
  await pool.query("UPDATE decisions SET status='active' WHERE id=$1",[decisions[0].id]);
  expect(await machineAuthority(pool,machineTask,env)).toBeTruthy();
  const {validF1Projection} = await import('../../lib/director-f1-projection-integrity.js');
  expect(await validF1Projection(pool, {...candidate.payload.director_coding_scope, manifest_digest:'f'.repeat(64)}, {historical:true})).toBe(false);
  expect(await validF1Projection(pool, candidate.payload.director_coding_scope, {historical:true})).toBe(true);
  await pool.query("UPDATE map_projection_nodes SET attributes=attributes || '{\"tampered\":true}'::jsonb WHERE run_id=$1 AND node_id=$2", [previousRun,oldNode.node_id]);
  expect((await read()).status).toBe(409);
  expect(await machineAuthority(pool,machineTask,env)).toBeNull();
  await pool.query('UPDATE map_projection_nodes SET attributes=$3 WHERE run_id=$1 AND node_id=$2', [previousRun,oldNode.node_id,oldNode.attributes]);
  await pool.query("UPDATE execution_grants SET state='revoked'");
  expect((await read()).status).toBe(409);
  expect(await machineAuthority(pool,machineTask,env)).toBeNull();
  await pool.query("UPDATE execution_grants SET state='active'");
  expect((await read()).status).toBe(200);
  await exerciseDelivery(pool,machineTask,env);
}
