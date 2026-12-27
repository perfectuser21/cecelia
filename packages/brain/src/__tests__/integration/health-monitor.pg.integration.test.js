import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../db-config.js';
import { assertAutoPoolTestDatabase } from '../helpers/auto-pool-test-database.js';
import { taskLeaseFixture, seedTask } from '../helpers/task-lease-pg-fixture.js';
import { runLayer2HealthCheck } from '../../health-monitor.js';
import { reconcileManagedCodingExit } from '../../lib/managed-coding-exit-reconcile.js';

vi.mock('../../executor.js', () => ({ getActiveProcesses: vi.fn(() => []) }));
vi.mock('../../drain.js', () => ({ getTaskLaunchIds: () => [] }));

let pool, close;
beforeEach(async () => {
  assertAutoPoolTestDatabase(DB_DEFAULTS);
  ({ pool, close } = await taskLeaseFixture());
  await pool.query(readFileSync(new URL('../../../migrations/043_dispatch_events.sql', import.meta.url), 'utf8'));
  await pool.query(`ALTER TABLE tasks ADD created_at timestamptz DEFAULT now()-interval '1 day',
      ADD blocked_reason text, ADD blocked_at timestamptz, ADD blocked_until timestamptz;
    CREATE TABLE projection_commands(entity_id uuid,entity_type text,command_type text);
    CREATE TABLE callback_queue(task_id uuid,processed_at timestamptz, retry_count int);
    CREATE TABLE cecelia_events(event_type text, source text, payload jsonb)`);
});
afterEach(async () => { await close?.(); });

it('保留旧事件，区分有头待核、静态队列、完成、重复派发和失败', async () => {
  await pool.query(`INSERT INTO cecelia_events VALUES ('layer2_health','old','{"level":"ok"}');
    INSERT INTO tasks(id,status,executor_kind,claimed_by,claimed_at,updated_at)
      SELECT gen_random_uuid(),'in_progress','headed-session','owner',now(),now()-interval '4 hours'
      FROM generate_series(1,12)`);
  await seedTask(pool, { payload: { headed_manual: true } });
  const id = await seedTask(pool, { status: 'completed' });
  await pool.query(`INSERT INTO dispatch_events(task_id,event_type) VALUES
    ($1,'dispatched'),($1,'dispatched'),($1,'failed_dispatch'),($1,'skipped')`, [id]);
  const result = await runLayer2HealthCheck(pool);
  expect(result).toMatchObject({ level: 'healthy', checks: {
    stuck_tasks: { value: 0, total: 12, headed: 12 },
    queue_depth: { value: 0, total: 1 },
    dispatched_1h: { value: 2, distinct_tasks: 1, repeated: 1, failed: 1 },
    completed_1h: { value: 1 },
  } });
  expect((await pool.query('SELECT payload FROM cecelia_events ORDER BY source')).rows)
    .toEqual([{ payload: result }, { payload: { level: 'ok' } }]);
});

it('空闲不报错，有真实需求仍告警，未知归属超过十项触发严重告警', async () => {
  await seedTask(pool, { status: 'completed' });
  await pool.query("UPDATE tasks SET completed_at=now()-interval '8 hours', updated_at=now()-interval '8 hours'");
  expect((await runLayer2HealthCheck(pool)).level).toBe('healthy');
  await seedTask(pool, { task_type: 'research' });
  expect((await runLayer2HealthCheck(pool)).failing).toEqual(['dispatched_1h','last_success_ago_min']);
  await pool.query(`INSERT INTO tasks(id,status,updated_at)
    SELECT gen_random_uuid(),'in_progress',now()-interval '3 hours' FROM generate_series(1,11)`);
  expect(await runLayer2HealthCheck(pool)).toMatchObject({ level: 'critical', checks: { stuck_tasks: { value: 11 } } });
});

it('只扣除当前运行的可靠退出回执', async () => {
  const run = randomUUID(), branch = 'cp-test', repo = 'perfectuser21/cecelia';
  const id = await seedTask(pool, { status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
    claimed_by: 'brain-tick-7', payload: { orchestrator: 'codex-bridge', work_kind: 'coding_mutation',
      current_run_id: run, base_repo: repo, branch } });
  const identity = { task_id: id, run_id: run, machine_id: 'us-mac-m4', account_id: 'team6', branch, repo };
  await pool.query('INSERT INTO task_runs(task_id,run_id,context) VALUES($1,$2,$3)',
    [id, run, { coding_launch: { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' } }]);
  const inspect = async () => ({ ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1 });
  expect((await reconcileManagedCodingExit({ pool, taskId: id }, { inspect, emit: vi.fn() })).status).toBe('failed');
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[id])).rows[0].status).toBe('blocked');
  await pool.query("UPDATE tasks SET status='in_progress',blocked_reason=NULL,blocked_at=NULL,updated_at=now()-interval '4 hours'");
  expect((await runLayer2HealthCheck(pool)).checks.stuck_tasks).toMatchObject({ value: 0, exited: 1 });
  await pool.query("UPDATE tasks SET claimed_at=now()");
  expect((await runLayer2HealthCheck(pool)).checks.stuck_tasks.value).toBe(1);
});

it('派发证据缺失不报健康', async () => {
  await pool.query('ALTER TABLE dispatch_events RENAME TO unavailable');
  expect(await runLayer2HealthCheck(pool)).toMatchObject({ level: 'unknown', checks: { dispatched_1h: { available: false } } });
});

it('队列证据不可用时不把零派发解释成空闲或阻塞', async () => {
  await seedTask(pool, { task_type: 'research' });
  await pool.query('ALTER TABLE task_runs RENAME TO unavailable');
  expect(await runLayer2HealthCheck(pool)).toMatchObject({ level: 'unknown', checks: {
    queue_depth: { available: false }, stuck_tasks: { available: false }, dispatched_1h: { value: 0, ok: null },
  } });
});

it.each([0, 4, 11])('归属复查失联仍保留 %i 条已知风险', async risk => {
  const { getActiveProcesses } = await import('../../executor.js');
  await seedTask(pool, { status: 'in_progress', executor_kind: 'headed-session', claimed_by: 'owner' });
  await pool.query("UPDATE tasks SET updated_at=now()-interval '4 hours'");
  await pool.query(`INSERT INTO tasks(id,status,updated_at)
    SELECT gen_random_uuid(),'in_progress',now()-interval '3 hours' FROM generate_series(1,$1::int)`, [risk]);
  getActiveProcesses.mockImplementationOnce(() => { throw Error('registry unavailable'); });
  const result = await runLayer2HealthCheck(pool);
  expect(result.checks.stuck_tasks).toMatchObject({ value: risk, total: risk + 1, unresolved: 1, available: false });
  expect(result.level).toBe(risk === 11 ? 'critical' : risk === 4 ? 'warning' : 'unknown');
});
