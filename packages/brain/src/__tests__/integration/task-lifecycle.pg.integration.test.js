import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { seedTask, taskLeaseFixture } from '../helpers/task-lease-pg-fixture.js';
import { claimTaskWithLease, setBrainLease } from '../../lib/task-lease.js';
import { finishTaskLease } from '../../lib/task-lease-finish.js';
import { inspectLifecycle, reconcileLifecycle } from '../../lib/task-lifecycle.js';

let fx, pool;
const worker = { task_type: 'content-pipeline', executor_kind: 'external-worker' };
const request = id => ({ id, rowVersion: 0, actor: 'reviewer', reason: '核对租约和原成功回执' });

beforeEach(async () => {
  fx = await taskLeaseFixture();
  pool = fx.pool;
  await pool.query(`ALTER TABLE tasks ADD row_version integer NOT NULL DEFAULT 0,
    ADD blocked_reason text, ADD blocked_at timestamptz, ADD blocked_until timestamptz,
    ADD driver_heartbeat_at timestamptz, ADD quality_gate text DEFAULT 'pending',
    ADD review_status text DEFAULT 'pending'`);
});
afterEach(async () => { await fx?.close(); });

async function claimed() {
  const taskId = await seedTask(pool, worker);
  const claimer = 'pipeline-worker';
  const claim = await claimTaskWithLease(pool, {
    taskId, claimer, executorKind: worker.executor_kind, start: true, leaseSeconds: 120, onExpire: 'fail',
  });
  expect(claim.status).toBe(200);
  return { taskId, claimer, claimEpoch: claim.body.claim_epoch };
}

async function drifted() {
  const owner = await claimed();
  const receipt = await finishTaskLease(pool, {
    ...owner, status: 'completed', result: { artifact: 'manifest', count: 2 },
  }, { afterTransition: async () => {} });
  expect(receipt.status).toBe(200);
  await pool.query("UPDATE tasks SET status='in_progress' WHERE id=$1", [owner.taskId]);
  return owner.taskId;
}

it('按类型区分活跃租约、运行、历史未知和待核验交付，排除专属回收器', async () => {
  const { taskId } = await claimed();
  const unknown = await seedTask(pool, { status: 'blocked', task_type: 'historical' });
  const running = await seedTask(pool, { status: 'in_progress' });
  const merged = await seedTask(pool, { status: 'blocked', task_type: 'dev' });
  await seedTask(pool, { status: 'in_progress', task_type: 'codex_dev' });
  await pool.query("UPDATE tasks SET updated_at=now()-interval '90 days'");
  await pool.query("INSERT INTO task_runs(task_id,run_id) VALUES ($1,'live')", [running]);
  await pool.query("UPDATE tasks SET pr_merged_at=now() WHERE id=$1", [merged]);
  const rows = await inspectLifecycle(pool);
  expect(Object.fromEntries(rows.map(r => [r.id, r.reason]))).toEqual({
    [taskId]: 'active_lease', [unknown]: 'unknown_type', [running]: 'open_run', [merged]: 'unverified_delivery',
  });
  expect(await inspectLifecycle(pool, { type: worker.task_type })).toHaveLength(1);
  for (const id of [taskId, unknown, running, merged]) {
    await expect(reconcileLifecycle(pool, request(id))).rejects.toMatchObject({ statusCode: 409 });
  }
});

it('只恢复有原回执的错挂状态，并发重放仅写一次审计且不派生任务', async () => {
  const id = await drifted();
  const query = execFileSync(process.execPath, ['scripts/task-lifecycle.mjs', '--id', id], {
    env: { ...process.env, PGOPTIONS: '-c search_path=' + fx.schema }, encoding: 'utf8',
  });
  expect(JSON.parse(query).counts).toEqual({ [worker.task_type]: { ready_to_close: 1 } });
  expect(query).not.toContain('manifest');
  expect(await inspectLifecycle(pool)).toMatchObject([{ id, group: 'ready_to_close' }]);
  await expect(reconcileLifecycle(pool, { ...request(id), rowVersion: 1 })).rejects.toMatchObject({ statusCode: 409 });
  const results = await Promise.all([reconcileLifecycle(pool, request(id)), reconcileLifecycle(pool, request(id))]);
  expect(results.map(r => r.replayed).sort()).toEqual([false, true]);
  expect(await inspectLifecycle(pool, { id })).toMatchObject([{ group: 'terminal', status: 'completed' }]);
  expect((await pool.query('SELECT id, claimed_by, row_version FROM tasks')).rows).toEqual([{ id, claimed_by: null, row_version: 1 }]);
  expect((await pool.query("SELECT payload FROM task_events WHERE event_type='lifecycle_reconciled'")).rows)
    .toMatchObject([{ payload: { actor: 'reviewer', from: 'in_progress', to: 'completed', evidence: { result_sha256: expect.any(String) } } }]);
});

it.each([
  "UPDATE tasks SET status='blocked', blocked_reason='owner_decision', blocked_at=now(), blocked_until=now()+interval '1 day' WHERE id=$1",
  "UPDATE tasks SET blocked_reason='owner_decision' WHERE id=$1",
  "UPDATE tasks SET claimed_by='next' WHERE id=$1",
  "UPDATE tasks SET review_status='rejected' WHERE id=$1",
  "UPDATE tasks SET result=result-'external_execution' WHERE id=$1",
  "UPDATE task_leases SET claimed_at=claimed_at+interval '1 microsecond' WHERE task_id=$1",
  "INSERT INTO task_runs(task_id,run_id) VALUES ($1,'next')",
  "INSERT INTO tasks(id,parent_task_id,status) VALUES (gen_random_uuid(),$1,'in_progress')",
])('锁内复核后拒绝发生变化的证据 %s', async sql => {
  const id = await drifted();
  await pool.query(sql, [id]);
  const before = await inspectLifecycle(pool, { id });
  await expect(reconcileLifecycle(pool, request(id))).rejects.toMatchObject({ statusCode: 409 });
  expect(await inspectLifecycle(pool, { id })).toEqual(before);
});

it('Brain 自派租约无需外部领取者，外部领取者变更仍视为冲突', async () => {
  const id = await seedTask(pool, { status: 'in_progress', executor_kind: 'native-agent' });
  await setBrainLease(pool, id, 120);
  expect(await inspectLifecycle(pool, { id })).toMatchObject([{ group: 'executing', reason: 'active_lease' }]);
  const { taskId } = await claimed();
  await pool.query("UPDATE tasks SET claimed_by='other' WHERE id=$1", [taskId]);
  expect(await inspectLifecycle(pool, { id: taskId })).toMatchObject([{ group: 'pending_verification', reason: 'conflicting_execution' }]);
});

function report(...args) {
  return JSON.parse(execFileSync(process.execPath, ['scripts/task-lifecycle.mjs', ...args], {
    env: { ...process.env, PGOPTIONS: '-c search_path=' + fx.schema + ' -c default_transaction_read_only=on' },
    encoding: 'utf8',
  }));
}

it('母单交付但未结时，三个独立 QA 补件全部保留并排除自动派发', async () => {
  const parent = await seedTask(pool, { status: 'in_progress', task_type: 'dev',
    executor_kind: 'headed-session', claimed_by: 'original' });
  await pool.query(`UPDATE tasks SET result='{"ship_terminal":{"pending_criteria":["review"]}}' WHERE id=$1`, [parent]);
  for (let i = 0; i < 3; i++) {
    const id = await seedTask(pool, { task_type: 'codex_test_gen', executor_kind: 'external-worker',
      payload: { registered_qa_author: { task_id: parent, pr: 7302 } } });
    await pool.query('UPDATE tasks SET parent_task_id=$1 WHERE id=$2', [parent, id]);
  }
  const { rows, summary } = report('--queued', '--type', 'codex_test_gen');
  expect(rows).toHaveLength(3);
  expect(summary).toMatchObject({ wait_reason: { qa_parent_open: 3 }, disposition: { hold: 3 }, dispatch: { excluded: 3 } });
  for (const row of rows) {
    expect(row).toMatchObject({ status: 'queued', group: 'pending_verification', disposition: 'hold',
      evidence: { parent_task_id: parent, parent_status: 'in_progress', parent_claimed_by: 'original',
        parent_has_delivery: true, qa_pr: '7302' } });
  }
  expect(report()).toMatchObject({
    owners: { original: 1 },
    rows: [{ id: parent, evidence: { queued_children: 3, pending_criteria: 1 } }],
  });
  await pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [parent]);
  expect(report('--queued').summary).toMatchObject({
    wait_reason: { qa_requires_review: 3 }, disposition: { verify: 3 }, dispatch: { excluded: 3 },
  });
  expect((await pool.query('SELECT count(*)::int n FROM task_events')).rows[0].n).toBe(0);
});

it('区分人工、外部认领、节点采样、静态排除和未知队列，不承诺运行时可派', async () => {
  const manual = await seedTask(pool, { executor_kind: 'headed-session', payload: { headed_manual: true } });
  const external = await seedTask(pool, worker);
  const unknown = await seedTask(pool, { task_type: 'historical' });
  const controlled = await seedTask(pool, { payload: { parallel_worker: true } });
  const sample = await seedTask(pool, { task_type: 'script_run', executor_kind: 'script',
    payload: { node_onboarding: { mode: 'sample', request: { name: 'private-sample' } } } });
  const { taskId } = await claimed();
  const missing = await seedTask(pool, { status: 'in_progress' });
  const { rows } = report('--queued');
  expect(JSON.stringify(rows)).not.toContain('private-sample');
  expect(Object.fromEntries(rows.map(r => [r.id, [r.wait_reason, r.disposition, r.dispatch]]))).toEqual({
    [manual]: ['headed_session', 'await_claim', 'excluded'],
    [external]: ['external_worker', 'await_claim', 'excluded'],
    [unknown]: ['unknown_type', 'verify', 'unknown'],
    [controlled]: ['outside_tick', 'hold', 'excluded'],
    [sample]: ['node_sample', 'verify', 'unknown'],
  });
  expect(report('--queued', '--id', taskId).rows).toEqual([]);
  expect(report().rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: taskId, wait_reason: 'active_lease', disposition: 'hold' }),
    expect.objectContaining({ id: missing, wait_reason: 'insufficient_evidence', disposition: 'verify' }),
  ]));
});

it('只读队列展示该脚本最近一次等待依据，保留历史缺项，不据此判定当前状态', async () => {
  const script = { task_type: 'script_run', executor_kind: 'script' };
  const id = await seedTask(pool, script);
  const legacy = await seedTask(pool, script);
  const other = await seedTask(pool, script);
  const before = report('--queued', '--type', 'script_run');
  const old = { host: 'studio', pressure: 1, reason: 'host_pressure', observed_at: '2026-12-26T08:09:41Z' };
  const latest = { ...old, observed_at: '2026-12-26T08:10:06Z', checked_at: '2026-12-26T08:10:07Z',
    cpu_pressure_percent: 100, memory_pressure_percent: 63, pressure_sources: ['load'] };
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES
    ($1,'script_host_resource_wait',$3,'2026-12-26T08:10:07Z'),
    ($1,'script_host_resource_wait',$4,'2026-12-26T08:10:06Z'),
    ($2,'script_host_resource_wait',$4,'2026-12-26T08:10:06Z'),
    ($1,'other','{}','2026-12-26T08:10:08Z')`, [id, legacy, { ...latest, private: 'hidden' }, old]);
  const { rows, summary } = report('--queued', '--type', 'script_run');
  expect(summary).toEqual(before.summary);
  const waits = Object.fromEntries(rows.map(row => [row.id, row.evidence.last_script_host_resource_wait]));
  expect(waits[id]).toEqual({ ...latest, event_at: expect.any(String) });
  expect(Date.parse(waits[id].event_at)).toBe(Date.parse('2026-12-26T08:10:07Z'));
  expect(waits[legacy]).toMatchObject({ ...old, checked_at: null, pressure_sources: null,
    cpu_pressure_percent: null, memory_pressure_percent: null });
  expect(waits[other]).toBeNull();
});

it('本期保锁续租与已停回执共同解释未关闭的运行账，旧事件不替代当前执行证据', async () => {
  const id = await seedTask(pool, { status: 'blocked', task_type: 'qiumi_task', claimed_by: 'brain-tick-7' });
  await setBrainLease(pool, id, 300);
  const receipt = { execution_stopped: true, evidence: { external_effects: 'unconfirmed' } };
  await pool.query("UPDATE tasks SET blocked_reason='owner_decision', result=$1", [{ native_agent: { needs_review: true, receipt } }]);
  await pool.query("INSERT INTO task_runs(task_id,run_id) VALUES ($1,'native')", [id]);
  await pool.query('UPDATE task_leases SET extend_count=2');
  await pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
    VALUES ($1,'native_agent_lease_retained_unsettled','{"source":"brain"}',now()-interval '1 day')`, [id]);
  expect(await inspectLifecycle(pool)).toMatchObject([{ group: 'executing', reason: 'active_lease' }]);
  await pool.query('UPDATE task_events SET created_at=now()');
  expect(await inspectLifecycle(pool, { id })).toMatchObject([{
    group: 'pending_verification', reason: 'native_lease_retained', wait_reason: 'native_lease_retained',
    evidence: { open_run: true, lease: 'active', heartbeat_count: 0, extend_count: 2,
      native_execution_stopped: true, native_external_effects: 'unconfirmed' },
  }]);
  await expect(reconcileLifecycle(pool, request(id))).rejects.toMatchObject({ statusCode: 409 });
  await pool.query('UPDATE task_leases SET heartbeat_count=1');
  expect(await inspectLifecycle(pool)).toMatchObject([{ group: 'executing', reason: 'active_lease' }]);
  await pool.query('UPDATE task_leases SET heartbeat_count=0');
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{native_agent,receipt,execution_stopped}','false')");
  expect(await inspectLifecycle(pool)).toMatchObject([{ group: 'executing', reason: 'active_lease' }]);
});

it('Commander 区分停止未知与已停待清理，活跃租约仍报执行中', async () => {
  const task = { status: 'in_progress', task_type: 'workflow_dispatch', claimed_by: 'workflow-commander-v2',
    payload: { commander_protocol: 'commander-v2' } };
  const id = await seedTask(pool, task);
  await setBrainLease(pool, id, 300);
  await pool.query("INSERT INTO task_runs(task_id,run_id) VALUES ($1,'commander')", [id]);
  const control = { phase: 'blocked', execution_stopped: false, failure: { reason: 'liveness_unknown' } };
  await pool.query('UPDATE tasks SET result=$1', [{ workflow_control: control }]);
  expect(await inspectLifecycle(pool)).toMatchObject([{ group: 'executing', wait_reason: 'active_lease' }]);
  await pool.query("UPDATE task_leases SET lease_until=now()-interval '1 minute'");
  expect(await inspectLifecycle(pool)).toMatchObject([{
    group: 'pending_verification', wait_reason: 'commander_stop_unknown',
    evidence: { commander_execution_stopped: false, open_run: true },
  }]);
  await pool.query("UPDATE task_runs SET status='failed', ended_at=now()");
  await pool.query("UPDATE task_leases SET released_at=now(), release_reason='commander_execution_stopped'");
  await pool.query('UPDATE tasks SET result=$1', [{ workflow_control: {
    phase: 'blocked', execution_stopped: true, delivery: { cleanup: { completed: false } }, verification: { verdict: 'FAIL' },
  } }]);
  expect(await inspectLifecycle(pool)).toMatchObject([{
    group: 'pending_verification', wait_reason: 'commander_cleanup_pending',
    evidence: { commander_execution_stopped: true, commander_cleanup_completed: false, commander_verdict: 'FAIL' },
  }]);
  await expect(reconcileLifecycle(pool, request(id))).rejects.toMatchObject({ statusCode: 409 });
});
