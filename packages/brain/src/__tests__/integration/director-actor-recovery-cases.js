import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodingMergeGateRouter } from '../../routes/coding-merge-gate.js';
import * as worker from '../../execution-directory/coding-worker.js';

const task_id = 'b825420c-1da0-41ff-b313-f620a9bc5a89';
const run_id = '4f07362a-04b6-4ee0-9bc6-db91a0d31da9';
const request_id = '8bbccccc-9c72-4470-878a-ccae8a63306c';
const body = { task_id, request_id, run_id };
const area = 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358';
const project = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
const identity = { task_id, run_id, machine_id: 'us-mac-m4', account_id: 'team6',
  repo: 'perfectuser21/cecelia', branch: 'cp-12260152-route-a08eb737' };
const launch = { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted',
  request_nonce: '6558b37f-a71d-4752-a7b7-e4a009a65f15' };
const running = { ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'running', request_nonce: randomUUID() };
const payload = {
  repo: 'cecelia',
  branch: 'cp-12260152-route-a08eb737',
  base_sha: 'a94d034d69af18ecd199fb29ddce316d80cabf7d',
  executor: 'codex',
  base_repo: 'perfectuser21/cecelia',
  map_scope: [
    'F1'
  ],
  work_kind: 'coding_mutation',
  depends_on: [],
  run_status: 'triggered',
  change_kind: 'capability_change',
  orchestrator: 'codex-bridge',
  current_run_id: '4f07362a-04b6-4ee0-9bc6-db91a0d31da9',
  director_request: true,
  run_triggered_at: '2026-12-26T01:58:48.419427+00:00',
  routing_receipt_id: '0bb32d88-d5da-4629-b9a1-41cb556dc8b4',
  director_request_id: '8bbccccc-9c72-4470-878a-ccae8a63306c',
  requested_task_type: 'codex_dev',
  director_request_hash: 'fa809b509151c2729d6d5d686a7ee7738cbf600039fbfe13e900aa8f3a201afd',
  impact_contract_required: false,
  default_execution_profile: 'capability-change-v1',
  execution_profile_override: null
};
const selection = {
  actor: 'codex:4f07362a-04b6-4ee0-9bc6-db91a0d31da9',
  intent: '让现有 get_project 只读返回当前项目 coding 开发目标的可提交资格与明确阻因，复用服务端准入判据并保持项目隔离、权限与生产开关不变',
  playbook: 'feature',
  acceptance: [
    '授权项目通过生产 get_project 可读到 coding 开发目标是否可提交及明确阻因',
    '未授权项目通过生产实现不会泄露其他项目数据、凭据或内部路由配置',
    '结果明确区分项目工作流目录与 Brain→codex_dev→P-Stack 路径，且不以工具存在或目录为空作为资格判据',
    '服务端既有准入判据被复用，现有只读调用兼容且权限与生产开关未放宽',
    '回归测试先失败后通过，并接入当前必需 CI',
    '未参与实现者对最新基线与候选完整 HEAD 分别运行生产实现并给出可追溯证据',
    'PR 在同一候选 HEAD 通过必需 CI、独立评审与合并门禁',
    '合并后目标分支包含约定结果，原任务完整读回后结单'
  ],
  source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7'
};

describe('Director 原单执行者恢复', () => {
  let pool, app, inspect;
  const auth = randomUUID();
  const post = (input = body, token = auth) =>
    request(app).post('/director-actor/recover').set('X-Internal-Token', token).send(input);
  const snapshot = async () => (await pool.query('SELECT result, claimed_by, status, payload FROM tasks')).rows[0];
  const events = async () => (await pool.query("SELECT payload FROM task_events WHERE event_type='director_actor_recovered'")).rows;

  beforeAll(async () => {
    const database = process.env.DB_NAME || 'cecelia_scratch';
    if (database !== 'cecelia_scratch' && !(process.env.CI === 'true' && database === 'cecelia_test')) {
      throw Error('仅可使用隔离库');
    }
    pool = new pg.Pool({ database, host: process.env.DB_HOST || '/tmp', user: process.env.DB_USER || process.env.USER,
      port: Number(process.env.DB_PORT || 5432), password: process.env.DB_PASSWORD || '', max: 1 });
    expect((await pool.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
    await pool.query(`
      SET search_path TO pg_temp;
      CREATE TEMP TABLE tasks(id uuid PRIMARY KEY, area_id uuid, project_id uuid, task_type text, executor_kind text,
        status text, claimed_by text, claimed_at timestamptz, payload jsonb, result jsonb, updated_at timestamptz,
        completed_at timestamptz, blocked_reason text, pr_status text, pr_url text, assigned_to text, review_status text DEFAULT 'pending');
      CREATE TEMP TABLE task_runs(id uuid, task_id uuid, run_id text, status text, started_at timestamptz,
        ended_at timestamptz, context jsonb);
      CREATE TEMP TABLE work_routing_receipts(id uuid, task_id uuid, source text, source_id text, repo text,
        canonical_task_type text, work_kind text, orchestrator text, supersedes_receipt_id uuid);
      CREATE TEMP TABLE task_events(id bigserial, task_id uuid, event_type text, payload jsonb);
      CREATE TEMP TABLE projection_commands(entity_type text, entity_id uuid, command_type text);
      CREATE TEMP TABLE callback_queue(task_id uuid, processed_at timestamptz);
      CREATE TEMP TABLE task_leases(task_id uuid, released_at timestamptz);
    `);
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', auth);
    inspect = vi.spyOn(worker, 'inspectManagedCodingRun');
    app = express().use(express.json(), createCodingMergeGateRouter({ pool }));
  });

  afterAll(async () => {
    inspect?.mockRestore();
    vi.unstubAllEnvs();
    await pool?.end();
  });

  beforeEach(async () => {
    inspect.mockReset().mockResolvedValue(running);
    await pool.query('TRUNCATE tasks, task_runs, work_routing_receipts, task_events, projection_commands, callback_queue, task_leases');
    await pool.query(`INSERT INTO tasks(id,area_id,project_id,task_type,executor_kind,status,claimed_by,claimed_at,payload,result)
      VALUES($1,$2,$3,'codex_dev','external-worker','in_progress','brain-tick-7','2026-12-26 01:58:48.309814+00',$4,$5)`,
    [task_id, area, project, payload, { coding_pathway_selection: selection }]);
    await pool.query(`INSERT INTO task_runs VALUES('d3f5e2c0-0f39-4fb9-a3b4-484767be13d9',$1,$2,'running',
      '2026-12-26 01:58:48.554246+00',NULL,$3)`, [task_id, run_id,
      { source: 'executor', executor: 'codex-bridge', task_type: 'codex_dev', coding_launch: launch }]);
    await pool.query(`INSERT INTO work_routing_receipts VALUES($1,$2,'api',$3,'cecelia','codex_dev','coding_mutation','codex-bridge',NULL)`,
      [payload.routing_receipt_id, task_id, `director:${area}:${project}:${request_id}`]);
  });

  it('并发请求只能恢复一次，保留原凭证及领取者', async () => {
    const results = await Promise.all([post(), post()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await snapshot()).toEqual({ status: 'in_progress', claimed_by: 'brain-tick-7', payload,
      result: { coding_pathway_selection: { ...selection, actor: 'brain-tick-7' } } });
    expect(await events()).toEqual([{ payload: expect.objectContaining({ ...body, claimed_by: 'brain-tick-7',
      original_selection: selection, coding_launch: launch, inspection: running }) }]);
  });

  it('未授权、错单、错运行和附带改写均拒绝', async () => {
    const before = await snapshot();
    expect((await post(body, '')).status).toBe(401);
    for (const patch of [{ task_id: randomUUID() }, { run_id: randomUUID() }, { request_id: randomUUID() },
      { actor: 'other' }, { acceptance: ['替换'] }]) {
      expect((await post({ ...body, ...patch })).status).toBe(400);
    }
    expect(await snapshot()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it.each([
    "UPDATE tasks SET claimed_by='other'",
    "UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond'",
    "UPDATE tasks SET status='failed'",
    "UPDATE tasks SET payload=payload||'{\"stop_requested\":true}'",
    "UPDATE tasks SET result=result||'{\"ship_candidate\":{}}'",
    "UPDATE tasks SET result=jsonb_set(result,'{coding_pathway_selection,acceptance,0}','\"替换\"')",
    "UPDATE task_runs SET ended_at=now()",
    "UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,account_id}','\"team1\"')",
    "INSERT INTO task_runs SELECT id,task_id,'other','running',now(),NULL,context FROM task_runs",
    "UPDATE work_routing_receipts SET source_id='other'",
    "INSERT INTO task_events(task_id,event_type) SELECT id,'owner_hold' FROM tasks",
    "INSERT INTO callback_queue(task_id) SELECT id FROM tasks",
  ])('拒绝状态变动 %s', async sql => {
    await pool.query(sql);
    const before = await snapshot();
    expect((await post()).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it.each([{ status: 'exited' }, { status: 'unknown' }, { run_id: randomUUID() }])('拒绝不匹配的实时回执 %j', async change => {
    inspect.mockResolvedValue({ ...running, ...change });
    const before = await snapshot();
    expect((await post()).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('审计写入失败时回滚身份', async () => {
    const before = await snapshot();
    await pool.query('ALTER TABLE task_events ADD CONSTRAINT deny_event CHECK (false)');
    try {
      expect((await post()).status).toBe(503);
      expect(await snapshot()).toEqual(before);
    } finally {
      await pool.query('ALTER TABLE task_events DROP CONSTRAINT deny_event');
    }
  });
});
