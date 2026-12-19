import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchOwnerFixtureSql, privateFixtureDatabase } from '../fixtures/private-fixture-db.js';

const bridge = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db.js', () => ({ default: { query: (...args) => bridge.query(...args) } }));
vi.mock('../../actions.js', () => ({ updateTask: vi.fn(), createTask: vi.fn() }));
vi.mock('../../quarantine.js', () => ({ handleTaskFailure: vi.fn() }));
vi.mock('../../slot-allocator.js', () => ({ shouldBypassBackpressure: () => false }));
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';

const project = randomUUID();
const repo = 'zenithjoy-toonflow';
const payload = {
  repo, base_repo: 'perfectuser21/zenithjoy-toonflow', base_ref: 'refs/heads/master', base_sha: 'a'.repeat(40),
  branch: 'cp-product-candidate', map_scope: ['toonflow_managed_coding'], work_kind: 'coding_mutation',
};
let fixture;

beforeEach(async () => {
  fixture = await privateFixtureDatabase('toonflowprojectgate', async db => {
    await db.query(`CREATE TABLE tasks (
      id uuid PRIMARY KEY, title text, description text, prd_content text, status text, priority text DEFAULT 'P1',
      started_at timestamptz, updated_at timestamptz DEFAULT now(), queued_at timestamptz DEFAULT now(),
      created_at timestamptz DEFAULT now(), payload jsonb, task_type text, metadata jsonb DEFAULT '{}',
      project_id uuid, goal_id uuid, claimed_by text, claimed_at timestamptz, executor_kind text);
      CREATE TABLE work_routing_receipts (id uuid PRIMARY KEY, task_id uuid, audio_source_plan_id uuid, anchor_generation integer DEFAULT 1,
        created_at timestamptz DEFAULT now(), repo text, pipeline text, map_scope jsonb, map_scope_validation_version text,
        impact_contract_required boolean, evidence jsonb, source text, source_id text, work_kind text, canonical_task_type text);
      ${dispatchOwnerFixtureSql}
      CREATE TABLE task_dependencies (from_task_id uuid, to_task_id uuid, edge_type text);
      CREATE TABLE harness_gap_dependencies (source_task_id uuid, status text);`);
  });
  bridge.query.mockImplementation((...args) => fixture.client.query(...args));
});
afterEach(async () => {
  bridge.query.mockReset();
  if (fixture) await fixture.close();
  fixture = null;
});

async function add({ status = 'queued', type = 'codex_dev', input = {}, projectId = project, claimedBy = null } = {}) {
  const id = randomUUID();
  await fixture.client.query(`INSERT INTO tasks (id, title, status, task_type, payload, project_id, claimed_by)
      VALUES ($1, 'fixture task', $2, $3, $4, $5, $6)`, [id, status, type, input, projectId, claimedBy]);
  return id;
}

async function addManaged({ patch = {}, evidence = {}, status, projectId, claimedBy, receipt = true } = {}) {
  const routingId = randomUUID();
  const input = { ...payload, routing_receipt_id: routingId, ...patch };
  const id = await add({ input, status, projectId, claimedBy });
  if (receipt) {
    await fixture.client.query(`INSERT INTO work_routing_receipts (id, task_id, repo, pipeline, map_scope,
        impact_contract_required, evidence) VALUES ($1,$2,$3,'agent_development',$4,false,$5)`,
    [routingId, id, repo, JSON.stringify(payload.map_scope),
      { branch: input.branch, base_ref: input.base_ref, base_sha: input.base_sha, ...evidence }]);
  }
  return id;
}

async function addUnrelatedProjectWork() {
  await add({ status: 'in_progress', type: 'research', input: { repo: 'cecelia' } });
  await add({ status: 'in_progress', type: 'dev', input: { ...payload, branch: 'cp-old-bootstrap',
    map_scope: ['toonflow_coding_bootstrap'], headed_manual: true } });
}

describe('Toonflow 原候选的真实 PostgreSQL 队列筛选', () => {
  it('同项目有研究单及 Toonflow 旧 headed bootstrap 时仍选中原受管普通编码单', async () => {
    await addUnrelatedProjectWork();
    const candidate = await addManaged();
    expect((await selectNextDispatchableTask(null))?.id).toBe(candidate);
  });

  it('另一个项目的同 scope 不扩大本项目互斥', async () => {
    await addUnrelatedProjectWork();
    await addManaged({ status: 'in_progress', projectId: randomUUID(), patch: { branch: 'cp-other-project' } });
    const candidate = await addManaged();
    expect((await selectNextDispatchableTask(null))?.id).toBe(candidate);
  });

  it('同项目有另一项已登记的普通受管 Toonflow 工作仍保持互斥', async () => {
    await addManaged({ status: 'in_progress', patch: { branch: 'cp-conflicting-product-work' } });
    await addManaged();
    expect(await selectNextDispatchableTask(null)).toBeNull();
  });

  it.each(['hard', 'gap', 'payload'])('真实 %s 依赖仍能挡住此候选', async kind => {
    await addUnrelatedProjectWork();
    const dependency = await add({ status: 'in_progress', type: 'research' });
    const candidate = await addManaged({ patch: kind === 'payload' ? { depends_on: [dependency] } : {} });
    if (kind === 'hard') {
      await fixture.client.query('INSERT INTO task_dependencies VALUES ($1,$2,$3)', [candidate, dependency, kind]);
    }
    if (kind === 'gap') {
      await fixture.client.query("INSERT INTO harness_gap_dependencies VALUES ($1,'pending')", [candidate]);
    }
    expect(await selectNextDispatchableTask(null)).toBeNull();
  });

  it.each([
    ['漏掉正式路由', { receipt: false }],
    ['路由冻结到不同分支', { evidence: { branch: 'cp-other-branch' } }],
    ['路由属于其他基线', { evidence: { base_sha: 'b'.repeat(40) } }],
    ['错误的从属仓', { patch: { repo: 'wrong-repo' } }],
    ['其他 scope', { patch: { map_scope: ['toonflow_coding_bootstrap_v2'] } }],
    ['两个 scope', { patch: { map_scope: ['toonflow_managed_coding', 'unrelated'] } }],
    ['非正式冻结基线', { patch: { base_sha: 'latest' } }],
    ['已认领', { claimedBy: 'someone-else' }],
  ])('%s 时同项目进行中任务仍阻断', async (_label, options) => {
    await addUnrelatedProjectWork();
    await addManaged(options);
    expect(await selectNextDispatchableTask(null)).toBeNull();
  });

  it('更新的路由回执替换原绑定后不能用旧回执放行', async () => {
    await addUnrelatedProjectWork();
    const id = await addManaged();
    await fixture.client.query(`INSERT INTO work_routing_receipts (id, task_id, anchor_generation, repo,
        pipeline, map_scope, impact_contract_required, evidence)
      SELECT $1, task_id, 2, repo, pipeline, map_scope, impact_contract_required, evidence
      FROM work_routing_receipts WHERE task_id=$2`, [randomUUID(), id]);
    expect(await selectNextDispatchableTask(null)).toBeNull();
  });

  it('旧路径的普通研究任务仍受同项目互斥', async () => {
    await addUnrelatedProjectWork();
    await add({ type: 'research' });
    expect(await selectNextDispatchableTask(null)).toBeNull();
  });
});
