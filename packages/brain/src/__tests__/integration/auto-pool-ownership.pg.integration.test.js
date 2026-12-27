import { runnerStatusCases, readRunnerStatus } from './runner-status.pg.js';
import { makeEnvelope } from '../../lib/commander-v2-contract.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { startRun, finishRun } from '../../lib/task-run.js';
import { setBrainLease } from '../../lib/task-lease.js';
import { beginBrainLaunch, finishBrainLaunch } from '../../drain.js';
import { DB_DEFAULTS } from '../../db-config.js';
import { assertAutoPoolTestDatabase } from '../helpers/auto-pool-test-database.js';
import { taskLeaseFixture, seedTask } from '../helpers/task-lease-pg-fixture.js';

// Only external resource observations are controlled; claim HTTP, SQL and budget are real.
const context = vi.hoisted(() => ({ pool: null, processes: [], registryError: false }));
vi.mock('../../db.js', () => ({ default: {
  query: (...args) => context.pool.query(...args),
  connect: (...args) => context.pool.connect(...args),
}, getPoolHealth: () => ({ total: 1, idle: 1, waiting: 0 }) }));
vi.mock('../../executor.js', () => ({
  MAX_SEATS: 11, PHYSICAL_CAPACITY: 11,
  getEffectiveMaxSeats: () => 11,
  getBudgetCap: () => ({ physical: 11, budget: 11, effective: 11 }),
  checkServerResources: () => ({ effectiveSlots: 11, metrics: { max_pressure: 0.1 } }),
  getActiveProcessCount: () => context.processes.length,
  getActiveProcesses: () => { if (context.registryError) throw Error('fixture registry unavailable'); return context.processes; },
}));
vi.mock('../../fleet-resource-cache.js', () => ({
  getFleetStatus: () => [], getRemoteCapacity: () => null, getTotalEffectiveSlots: () => context.fleetSlots ?? 11,
}));
vi.mock('../../platform-utils.js', async importActual => ({
  ...await importActual(), listProcessesWithElapsed: () => [], listProcessesWithPpid: () => [],
  getBrainRssMB: () => 100,
}));

let fx, app, calculateSlotBudget, resetBudget;
beforeAll(async () => {
  assertAutoPoolTestDatabase(DB_DEFAULTS);
  fx = await taskLeaseFixture(); context.pool = fx.pool;
  const identity = (await fx.pool.query('SELECT current_database() AS database, current_schema() AS schema')).rows[0];
  expect(identity.database).toBe(DB_DEFAULTS.database);
  expect(identity.schema).toBe(fx.schema);
  expect(identity.schema).toMatch(/^task_lease_[a-f0-9]{32}$/);
  await fx.pool.query(`CREATE TABLE workflows(id uuid PRIMARY KEY, status text);
    CREATE TABLE callback_queue(task_id uuid,run_id text,processed_at timestamptz);
    CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text);
    ALTER TABLE tasks ADD COLUMN blocked_reason text, ADD COLUMN blocked_at timestamptz, ADD COLUMN blocked_until timestamptz;
    CREATE TABLE capacity_reservations(task_id uuid,status text);
    CREATE TABLE kernel_controller_sessions(task_id uuid,status text);
    CREATE TABLE headed_task_takeovers(task_id uuid);
    CREATE TABLE initiative_runs(current_task_id uuid,phase text);
    ALTER TABLE task_runs ADD COLUMN workflow_id uuid, ADD COLUMN notion_id text,
      ADD COLUMN notion_digest text, ADD COLUMN notion_synced_at timestamptz;
    ALTER TABLE tasks ADD COLUMN trigger_source text;
    CREATE TABLE system_registry(id uuid, type text, name text, status text, metadata jsonb);
    CREATE TABLE work_routing_receipts(id uuid, task_id uuid, source text, source_id text,
      canonical_task_type text, evidence jsonb, created_at timestamptz);
    CREATE TABLE alertness_escalations(id serial PRIMARY KEY, timestamp timestamptz, actions_taken jsonb)`);
  const router = (await import('../../routes/task-tasks.js')).default;
  app = express().use(express.json()).use('/api/brain/tasks', router);
  const budget = await import('../../slot-allocator.js');
  calculateSlotBudget = budget.calculateSlotBudget; resetBudget = budget._resetSlotBuffer;
});

describe('队列压力只计算现役tick归属需求', { concurrent: false }, () => {
  it('槽位背压保留排队总数，退役补件和已有执行归属不挤占可派队列', async () => {
    const retired = [{ registered_qa_author: {} }, { harness_mode: 't' },
      { coding_workflow: true }, { kernel_continuation: true }];
    for (let i = 0; i < 22; i++) {
      await seedTask(fx.pool, { task_type: 'codex_test_gen', payload: retired[i % retired.length] });
    }
    for (const payload of [{ headed_manual: true }, { common_runner: null }, { parallel_worker: 'true' },
      { commander_protocol: 'commander-v2' }, { commander_protocol: 'commander-foundation-v1' }]) {
      await seedTask(fx.pool, { task_type: 'research', payload });
    }
    await seedTask(fx.pool, { task_type: 'research', claimed_by: 'worker' });
    await seedTask(fx.pool, { task_type: 'project' });
    const taskId = await seedTask(fx.pool, { task_type: 'qiumi_task' });
    expect((await startRun({ taskId, runId: randomUUID(), source: 'native-agent' }, { pool: fx.pool }))?.id).toBeTruthy();
    await seedTask(fx.pool, { status: 'pending', task_type: 'research' });
    await seedTask(fx.pool, { task_type: 'script_run' });
    const { getQueueDepth } = await import('../../slot-allocator.js');
    expect(await getQueueDepth()).toBe(31);
    expect((await calculateSlotBudget()).backpressure).toMatchObject({
      queue_total: 31, queue_depth: 1, queue_pressure: false, override_burst_limit: null,
    });
    for (let i = 0; i < 19; i++) await seedTask(fx.pool, { task_type: 'research' });
    expect((await calculateSlotBudget()).backpressure).toMatchObject({
      queue_total: 50, queue_depth: 20, queue_pressure: false,
    });
    await seedTask(fx.pool, { task_type: 'codex_qa' });
    expect((await calculateSlotBudget()).backpressure).toMatchObject({
      queue_total: 51, queue_depth: 21, queue_pressure: true, override_burst_limit: 3,
    });
  });

  async function queueMetric() {
    return (await (await import('../../alertness/metrics.js')).collectMetrics()).queueDepth;
  }

  async function queueDiagnosis(queueDepth) {
    const { diagnoseProblem } = await import('../../alertness/diagnosis.js');
    const sample = { queueDepth };
    return diagnoseProblem(sample, Array.from({ length: 3 }, () => ({ metrics: sample })));
  }

  it('超过60个人工记账加2条真实自动需求不误报队列阻塞', async () => {
    for (let i = 0; i < 72; i++) {
      await seedTask(fx.pool, { payload: { headed_manual: i % 2 ? true : 'true' } });
    }
    await seedTask(fx.pool, { task_type: 'research' });
    await seedTask(fx.pool, { task_type: 'script_run' });
    expect((await fx.pool.query("SELECT count(*)::int AS n FROM tasks WHERE status='queued'")).rows[0].n).toBe(74);
    const metric = await queueMetric();
    expect(metric.value).toBe(2);
    expect(metric).toMatchObject({ tickDemand: 2, total: 74 });
    expect((await queueDiagnosis(metric)).issues).not.toContain('queue_blockage');
  });

  it('超过60条真正自动需求仍按原阈值触发队列保护，代码和原生任务也计入', async () => {
    const workflow = randomUUID();
    await fx.pool.query("INSERT INTO workflows(id,status) VALUES($1,'active')", [workflow]);
    for (let i = 0; i < 60; i++) {
      await seedTask(fx.pool, { task_type: i % 2 ? 'qiumi_task' : 'script_run',
        payload: i % 2 ? {} : { runtime_requires_llm: false, workflow_id: workflow } });
    }
    const boundary = await queueMetric();
    expect(boundary.value).toBe(60);
    expect((await queueDiagnosis(boundary)).issues).not.toContain('queue_blockage');
    await seedTask(fx.pool, { task_type: 'qiumi_task' });
    const metric = await queueMetric();
    expect(metric.value).toBe(61);
    expect(metric.tickDemand).toBe(61);
    expect((await queueDiagnosis(metric)).issues).toContain('queue_blockage');
  });

  it('明确非tick归属边界与原NULL认领语义一致，未知类型保守计入', async () => {
    for (const payload of [{ headed_manual: true }, { headed_manual: 'true' },
      { parallel_worker: true }, { parallel_worker: 'true' }, { common_runner: null }]) {
      await seedTask(fx.pool, { payload });
    }
    await seedTask(fx.pool, { task_type: 'project' });
    await seedTask(fx.pool, { claimed_by: 'fixture-owned' });
    await seedTask(fx.pool, { claimed_by: '' });
    await seedTask(fx.pool, { task_type: 'unknown-future-automatic' });
    await seedTask(fx.pool, { status: 'pending', task_type: 'research' });
    const metric = await queueMetric();
    expect(metric.tickDemand).toBe(2);
    expect(metric).toMatchObject({ value: 1, total: 10 });
  });

  it('真实降级UPDATE不得暂停明确人工记账，普通自动任务仍暂停并留痕', async () => {
    const manual = await seedTask(fx.pool, { payload: { headed_manual: true } });
    const automatic = await seedTask(fx.pool, { task_type: 'research' });
    await fx.pool.query("UPDATE tasks SET priority='P2',trigger_source='api' WHERE id=ANY($1)", [[manual, automatic]]);
    const { executeResponse } = await import('../../alertness/escalation.js');
    await executeResponse({ actions: [{ type: 'pause_low_priority', params: { priorities: ['P2', 'P3'] } }] });
    const rows = (await fx.pool.query('SELECT id,status,error_message,status_history FROM tasks ORDER BY id')).rows;
    expect(rows.find(row => row.id === manual).status).toBe('queued');
    expect(rows.find(row => row.id === automatic)).toMatchObject({ status: 'paused', error_message: 'escalation_graceful_degrade' });
    expect(rows.find(row => row.id === automatic).status_history.at(-1)).toMatchObject({
      from: 'queued', to: 'paused', source: 'escalation_graceful_degrade',
    });
  });
});
beforeEach(async () => {
  context.processes = []; context.registryError = false; resetBudget();
  await fx.pool.query('TRUNCATE tasks, task_runs, task_events, task_leases CASCADE');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); delete context.fleetSlots; });
afterAll(async () => { await fx?.close(); });

async function claim({ kind = 'headed-session', payload = {}, taskType = 'research', leaseSeconds } = {}) {
  const id = await seedTask(fx.pool, { status: 'in_progress', task_type: taskType, payload });
  const response = await request(app).post(`/api/brain/tasks/${id}/claim`)
    .send({ claimer: `fixture-${id}`, executor_kind: kind, lease_seconds: leaseSeconds });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.executor_kind).toBe(kind);
  return id;
}

runnerStatusCases({ context, claim, calculateBudget: () => calculateSlotBudget() });

describe('真实目录记账与自动执行池归属', { concurrent: false }, () => {
  it('151条真实认领记录中144个有头记账不堵住正常自动池，未知与OpenClaw继续占位', async () => {
    for (let i = 0; i < 144; i++) await claim({ payload: i % 2 ? { headed_manual: true } : {} });
    for (let i = 0; i < 6; i++) await claim({ kind: 'openclaw-agent' });
    await claim({ kind: 'legacy-unknown' });
    const stored = (await fx.pool.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE executor_kind='headed-session' AND claimed_by IS NOT NULL
        AND claimed_at IS NOT NULL)::int AS headed FROM tasks WHERE status='in_progress'`)).rows[0];
    expect(stored).toEqual({ total: 151, headed: 144 });
    resetBudget();
    const budget = await calculateSlotBudget();
    expect(budget.taskPool.used).toBe(7);
    expect(budget.taskPool.available).toBe(4);
    expect(budget.dispatchAllowed).toBe(true);
  }, 30000);

  it('真实有头认领的同owner同epoch活租约也属于独立记账', async () => {
    await claim({ leaseSeconds: 120 });
    await claim({ payload: { headed_manual: true } });
    expect((await calculateSlotBudget()).taskPool.used).toBe(0);
  });

  it('原生进程已终态但资源清场未确认仍不可用有头标签豁免', async () => {
    const id = await claim(), runId = randomUUID();
    expect((await startRun({ taskId: id, runId, source: 'native-agent', context: { native_agent: { resource_bound: true } } }, { pool: fx.pool }))?.id).toBeTruthy();
    await finishRun({ runId, status: 'failed', result: { reason: 'fixture process exited without cleanup proof' } }, { pool: fx.pool });
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });

  it('真实外部worker的精确有效claim租约独立，不能仅按kind或类型放行', async () => {
    await claim({ kind: 'external-worker', taskType: 'content-pipeline', leaseSeconds: 120 });
    await claim({ kind: 'external-worker', taskType: 'content-pipeline' });
    await claim({ kind: 'external-worker', taskType: 'research', leaseSeconds: 120 });
    expect((await calculateSlotBudget()).taskPool.used).toBe(2);
  });

  it.each(['owner', 'microsecond', 'expired'])('不匹配或失效外部租约仍占位：%s', async mode => {
    const id = await claim({ kind: 'external-worker', taskType: 'content-pipeline', leaseSeconds: 120 });
    if (mode === 'owner') await fx.pool.query("UPDATE task_leases SET claimer='other-owner' WHERE task_id=$1", [id]);
    if (mode === 'expired') await fx.pool.query("UPDATE task_leases SET lease_until=NOW()-INTERVAL '1 second' WHERE task_id=$1", [id]);
    if (mode === 'microsecond') {
      const a = '2026-11-27 00:00:00.123001+00', b = '2026-11-27 00:00:00.123002+00';
      expect(new Date(a).getTime()).toBe(new Date(b).getTime());
      await fx.pool.query('UPDATE tasks SET claimed_at=$2::timestamptz WHERE id=$1', [id, a]);
      await fx.pool.query('UPDATE task_leases SET claimed_at=$2::timestamptz WHERE task_id=$1', [id, b]);
    }
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });

  it.each(['invocation', 'registry', 'launch', 'native', 'brain-lease'])('真实managed反证覆盖有头标签：%s', async evidence => {
    const id = await claim(); let token;
    if (evidence === 'invocation') await fx.pool.query('UPDATE tasks SET payload=$2 WHERE id=$1', [id, { invocation: { dispatch: { run_id: randomUUID() } } }]);
    if (evidence === 'registry') context.processes = [{ taskId: id, runId: randomUUID(), alive: true, source: 'shared-activity-runner' }];
    if (evidence === 'launch') token = beginBrainLaunch(id);
    if (evidence === 'native') {
      const run = await startRun({ taskId: id, runId: randomUUID(), source: 'native-agent', context: { native_agent: { resource_bound: true } } }, { pool: fx.pool });
      expect(run?.id).toBeTruthy();
      // No self-reported Task.result is needed to preserve server-side native ownership.
    }
    if (evidence === 'brain-lease') {
      await setBrainLease(fx.pool, id, 60);
      await fx.pool.query("UPDATE task_leases SET lease_until=NOW()-INTERVAL '1 hour' WHERE task_id=$1", [id]);
    }
    try { expect((await calculateSlotBudget()).taskPool.used).toBe(1); }
    finally { if (token) finishBrainLaunch(token); }
  });

  it('缺认领和未知执行体不获豁免，released历史租约不覆盖当前可信独立认领', async () => {
    await seedTask(fx.pool, { status: 'in_progress', executor_kind: 'headed-session' });
    await claim({ kind: 'legacy-unknown' });
    const id = await claim({ leaseSeconds: 120 });
    await fx.pool.query("UPDATE task_leases SET released_at=NOW(),claimer='historical-owner' WHERE task_id=$1", [id]);
    expect((await calculateSlotBudget()).taskPool.used).toBe(2);
  });

  it.each(['owner', 'microsecond'])('新记录不从旧基数多减，原candidate漂移保持占位：%s', async mode => {
    const id = await claim();
    if (mode === 'microsecond') await fx.pool.query("UPDATE tasks SET claimed_at='2026-11-27 00:00:00.123001+00'::timestamptz WHERE id=$1", [id]);
    const original = fx.pool.query.bind(fx.pool); let injected = false;
    vi.spyOn(fx.pool, 'query').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!injected && result.rows[0]?.independent_tasks?.length) {
        injected = true;
        if (mode === 'owner') await original("UPDATE tasks SET claimed_by='new-owner' WHERE id=$1", [id]);
        else await original("UPDATE tasks SET claimed_at='2026-11-27 00:00:00.123002+00'::timestamptz WHERE id=$1", [id]);
        await seedTask({ query: original }, { status: 'in_progress', executor_kind: 'headed-session', claimed_by: 'new-independent' });
      }
      return result;
    });
    // A same-snapshot base=1 can only subtract its original, still-identical candidate.
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
    expect(injected).toBe(true);
  });

  it('复核读取失败保原基数，不把未知当空闲', async () => {
    await claim();
    const original = fx.pool.query.bind(fx.pool); let failNext = false;
    vi.spyOn(fx.pool, 'query').mockImplementation(async (...args) => {
      if (failNext) { failNext = false; throw Error('fixture observation unavailable'); }
      const result = await original(...args);
      if (result.rows[0]?.independent_tasks?.length) failNext = true;
      return result;
    });
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });

  it('registry观测失败不授独立豁免，基数保持占位', async () => {
    await claim(); context.registryError = true;
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });

  it('两次观测之间出现真实Task关联controller时保守占位', async () => {
    const id = await claim(); const original = fx.pool.query.bind(fx.pool); let injected = false;
    vi.spyOn(fx.pool, 'query').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!injected && result.rows[0]?.independent_tasks?.length) {
        injected = true; context.processes = [{ taskId: id, runId: randomUUID(), alive: true }];
      }
      return result;
    });
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
    expect(injected).toBe(true);
  });

  it('原匿名admission不新增容量政策，不会反占唯一待派发槽', async () => {
    await claim(); const token = beginBrainLaunch();
    try {
      const budget = await calculateSlotBudget();
      expect(budget.taskPool.used).toBe(0);
      expect(budget.taskPool.available).toBe(11);
    } finally { finishBrainLaunch(token); }
  });

  it('有头标签也不能覆盖不匹配的当前claim租约', async () => {
    const id = await claim({ leaseSeconds: 120 });
    await fx.pool.query("UPDATE task_leases SET claimer='unconfirmed-other-owner' WHERE task_id=$1", [id]);
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });

  it('连基数都读不到时闭锁而非used0放行', async () => {
    vi.spyOn(fx.pool, 'query').mockRejectedValue(Error('fixture database unavailable'));
    await expect(calculateSlotBudget()).rejects.toThrow();
  });

  it('严格JSONfalse且activeWorkflow的既有代码池边界保持，字符串false不获代码豁免', async () => {
    const workflow = randomUUID();
    await fx.pool.query("INSERT INTO workflows(id,status) VALUES($1,'active')", [workflow]);
    await claim({ kind: 'script', taskType: 'script_run', payload: { runtime_requires_llm: false, workflow_id: workflow } });
    await claim({ kind: 'script', taskType: 'script_run', payload: { runtime_requires_llm: 'false', workflow_id: workflow } });
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
  });
});

describe('通用池按 Commander 实际执行归属计数', () => {
  async function commander(status = 'failed', variant) {
    const id = randomUUID();
    const definition = { snapshot_sha256: 'a'.repeat(64) };
    const payload = { commander_protocol: 'commander-v2', workflow_key: 'report', workflow_input: {}, workflow_definition: definition };
    const contract = { input_schema: { type: 'object' }, resources: {}, recovery: { max_attempts: 2, retry_safe: true, retry_on: ['execution_failed'] } };
    const envelope = makeEnvelope({ id, payload }, definition, contract, undefined,
      variant === 'retry' ? new Date() : new Date(Date.now() - 86400000));
    const { protocol, run_id, attempt, owner_epoch, input, input_sha256 } = envelope;
    const delivery = { protocol, task_id: id, run_id, attempt, owner_epoch, input, input_sha256, definition: envelope.definition,
      status, outputs: {}, effects: [], evidence: [], cleanup: { completed: true, evidence: [] } };
    if (variant === 'cleanup-failed') delivery.cleanup = { completed: false, lock_status: 'unknown' };
    if (variant === 'cleanup-missing') delete delivery.cleanup.completed;
    if (variant === 'cleanup-string') delivery.cleanup.completed = 'true';
    const control = { envelope, delivery, phase: 'blocked', launch_state: 'sent', execution_stopped: true,
      failure: { reason: status === 'completed' ? 'verification_failed' : 'execution_failed' },
      verification: { verdict: status === 'completed' ? 'INCONCLUSIVE' : 'FAIL' },
      resume_condition: status === 'blocked' ? 'no_compatible_verified_fallback' : 'recovery_budget_exhausted' };
    if (variant === 'unknown') {
      control.execution_stopped = false;
      control.failure.reason = 'liveness_unknown';
      control.resume_condition = 'official_child_wait_or_delivery';
      delete control.delivery;
    }
    await seedTask(fx.pool, { id, status: 'in_progress', task_type: 'workflow_dispatch', executor_kind: 'openclaw-agent',
      claimed_by: 'workflow-commander-v2', payload: { ...payload, run_id } });
    await fx.pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, { workflow_control: control, delivery: control.delivery }]);
    if (variant === 'missing') return id;
    const deps = { pool: fx.pool, strict: true, emit: async () => {} };
    expect((await startRun({ taskId: id, runId: run_id, source: variant === 'foreign' ? 'dispatcher' : 'workflow-commander-v2',
      context: { commander_envelope: envelope } }, deps)).created).toBe(true);
    if (variant !== 'unknown') {
      if (variant === 'identity') delivery.owner_epoch++;
      expect((await finishRun({ runId: run_id, status: status === 'completed' ? 'completed' : 'failed',
        result: { delivery } }, deps)).updated).toBe(true);
    }
    return id;
  }

  it('十条在办仅扣除四条已清场，清场失败、存活未知与四条编码仍占位', async () => {
    for (const status of ['completed', 'completed', 'completed', 'blocked']) await commander(status);
    await commander('failed', 'cleanup-failed');
    await commander('failed', 'unknown');
    for (let i = 0; i < 4; i++) await seedTask(fx.pool, { task_type: 'codex_dev', status: 'in_progress' });
    expect((await calculateSlotBudget()).taskPool.used).toBe(6);
    expect((await fx.pool.query("SELECT count(*)::int AS n FROM tasks WHERE status='in_progress'")).rows[0].n).toBe(10);
  });

  async function childOf(parent, status) {
    const id = await seedTask(fx.pool, { task_type: 'research', status });
    await fx.pool.query('UPDATE tasks SET parent_task_id=$2 WHERE id=$1', [id, parent]);
    return id;
  }

  it('子单未终态或仍有未结束运行时保留父单，核验子单已结束才扣除', async () => {
    const parent = await commander('completed');
    const child = await childOf(parent, 'in_progress');
    const runId = randomUUID();
    const deps = { pool: fx.pool, strict: true, emit: async () => {} };
    expect((await calculateSlotBudget()).taskPool.used).toBe(2);
    expect((await startRun({ taskId: child, runId, source: 'dispatcher' }, deps)).created).toBe(true);
    await fx.pool.query("UPDATE tasks SET status='failed' WHERE id=$1", [child]);
    expect((await calculateSlotBudget()).taskPool.used).toBe(1);
    expect((await finishRun({ runId, status: 'failed' }, deps)).updated).toBe(true);
    expect((await calculateSlotBudget()).taskPool.used).toBe(0);
  });

  it.each(['cleanup-failed', 'cleanup-missing', 'cleanup-string',
    'retry', 'missing', 'foreign', 'identity', 'lease', 'running', 'launch', 'process', 'alias', 'unrecognized', 'registry'])(
    '证据不足或仍有执行归属时保留容量 %s', async variant => {
      const id = await commander('failed', variant);
      if (variant === 'lease') await setBrainLease(fx.pool, id, 60);
      if (variant === 'running') expect((await startRun({ taskId: id, runId: randomUUID(), source: 'dispatcher' }, { pool: fx.pool })).created).toBe(true);
      if (variant === 'process') context.processes = [{ taskId: id, alive: true }];
      if (variant === 'alias') {
        const { rows: [run] } = await fx.pool.query('SELECT run_id FROM task_runs WHERE task_id=$1', [id]);
        context.processes = [{ taskId: randomUUID(), runId: run.run_id, alive: true }];
      }
      if (variant === 'unrecognized') {
        await fx.pool.query("UPDATE task_runs SET status='unrecognized' WHERE task_id=$1", [id]);
      }
      if (variant === 'registry') context.registryError = true;
      const token = variant === 'launch' && beginBrainLaunch(id);
      try { expect((await calculateSlotBudget()).taskPool.used).toBe(1); }
      finally { if (token) finishBrainLaunch(token); }
    });

  it.each(['claim', 'lease', 'launch', 'run', 'child'])('两次观测之间出现变化不得减计 %s', async variant => {
    const id = await commander();
    const query = fx.pool.query.bind(fx.pool);
    let changed = false, token;
    vi.spyOn(fx.pool, 'query').mockImplementation(async (...args) => {
      const result = await query(...args);
      if (!changed && result.rows[0]?.independent_tasks?.length) {
        changed = true;
        if (variant === 'child') await childOf(id, 'queued');
        if (variant === 'run') await query('UPDATE task_runs SET updated_at=clock_timestamp() WHERE task_id=$1', [id]);
        if (variant === 'claim') await query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1", [id]);
        if (variant === 'lease') await setBrainLease({ query }, id, 60);
        if (variant === 'launch') token = beginBrainLaunch(id);
      }
      return result;
    });
    try {
      expect((await calculateSlotBudget()).taskPool.used).toBe(1);
      expect(changed).toBe(true);
    } finally { if (token) finishBrainLaunch(token); }
  });
});

it.each(['failed', 'candidate'])('受管编程 %s 只释放当前、稳定且无执行者的通用占位', async mode => {
  const { countAutoDispatchInProgress, countManagedCodingInProgress } = await import('../../lib/slot-ownership-count.js');
  const run = randomUUID(), branch = 'cp-managed', repo = 'perfectuser21/cecelia';
  const id = await seedTask(fx.pool, { status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
    claimed_by: 'brain-tick-7', payload: { orchestrator: 'codex-bridge', work_kind: 'coding_mutation',
      current_run_id: run, base_repo: repo, branch } });
  const identity = { task_id: id, run_id: run, machine_id: 'us-mac-m4', account_id: 'team6', branch, repo };
  await fx.pool.query(`INSERT INTO task_runs(task_id,run_id,context) VALUES($1,$2,$3)`,
    [id, run, { coding_launch: { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' } }]);
  if (mode === 'candidate') {
    await fx.pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [id, { ship_candidate: { task_id: id, repo,
      actor: 'prior-owner', stage: 'candidate', schema_version: 1, merged: false, pr_state: 'OPEN' } }]);
  }
  expect(await countAutoDispatchInProgress()).toBe(1);
  const { reconcileManagedCodingExit } = await import('../../lib/managed-coding-exit-reconcile.js');
  const inspect = async () => ({ ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1 });
  expect((await reconcileManagedCodingExit({ pool: fx.pool, taskId: id }, { inspect, emit: vi.fn() })).status)
    .toBe(mode === 'candidate' ? 'released' : 'failed');
  if (mode === 'failed') {
    expect((await fx.pool.query('SELECT status FROM tasks WHERE id=$1',[id])).rows[0].status).toBe('blocked');
    await fx.pool.query("UPDATE tasks SET status='in_progress',blocked_reason=NULL,blocked_at=NULL WHERE id=$1",[id]);
  }
  expect(await countAutoDispatchInProgress()).toBe(0);
  expect((await readRunnerStatus()).zones.taskPool.slots.some(slot => slot.task_id === id)).toBe(false);
  const writer = await fx.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0))", [id]);
    expect(await countAutoDispatchInProgress()).toBe(1);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  await fx.pool.query(`UPDATE task_runs SET result=result #- '{managed_coding_exit,status}'
    #- '{managed_coding_exit,schema_version}' WHERE task_id=$1`, [id]);
  expect(await countManagedCodingInProgress()).toBe(0);
  expect(await countAutoDispatchInProgress()).toBe(0);
  await setBrainLease(fx.pool, id, 60);
  expect(await countAutoDispatchInProgress()).toBe(1);
  await fx.pool.query("UPDATE task_leases SET released_at=NOW() WHERE task_id=$1", [id]);
  expect((await calculateSlotBudget()).taskPool.used).toBe(0);
  for (const update of [
    'UPDATE tasks SET updated_at=NOW() WHERE id=$1',
    'UPDATE task_runs SET updated_at=NOW() WHERE task_id=$1',
    'UPDATE task_leases SET heartbeat_at=NOW() WHERE task_id=$1',
  ]) {
    const query = fx.pool.query.bind(fx.pool);
    const spy = vi.spyOn(fx.pool, 'query').mockImplementationOnce(async (...args) => {
      const baseline = await query(...args);
      await query(update, [id]);
      return baseline;
    });
    expect(await countAutoDispatchInProgress()).toBe(1);
    spy.mockRestore();
  }
  context.processes = [{ taskId: randomUUID(), runId: run }];
  expect(await countAutoDispatchInProgress()).toBe(1);
  context.processes = [];
  await fx.pool.query('INSERT INTO task_runs(task_id,run_id) VALUES($1,$2)', [id, randomUUID()]);
  expect(await countAutoDispatchInProgress()).toBe(1);
  await fx.pool.query('DELETE FROM task_runs WHERE task_id=$1 AND run_id<>$2', [id, run]);
  await fx.pool.query(`UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,account_id}','"team2"') WHERE task_id=$1`, [id]);
  expect(await countAutoDispatchInProgress()).toBe(1);
});
