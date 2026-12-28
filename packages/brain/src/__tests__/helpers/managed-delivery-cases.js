import { seedWorkspaceInspect } from './workspace-inspect-delivery.js';
import express from 'express';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { registerTaskReadRoutes } from '../../routes/task-read-routes.js';

export function managedDeliveryCases(database, delivery) {
  async function fixture({ rejected = false, count = 1, lease = true } = {}) {
    const db = database();
    const f = await delivery({ exit: { schema_version: 'fleet-coding-inspect/v1', status: 'exited' } });
    const managedRecovery = { claimer: f.legacy.claimed_by, claim_epoch: f.legacy.claimed_at,
      run_id: f.run, head_sha: (await f.task()).result.ship_candidate.head_sha };
    await db.query("DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_delivery_rejected'", [f.id]);
    await db.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
      SELECT $1,$2,$3,NOW()-interval '4 minutes' FROM generate_series(1,$4::int)`,
    [f.id, rejected ? 'managed_delivery_rejected' : 'managed_delivery_deferred',
      { code: rejected ? 'VERIFIED_MERGE_GITHUB_MISMATCH' : 'DIRECTOR_RESULT_READ_REQUIRED' }, count]);
    if (lease) await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id,claimed_by,claimed_at,NOW()+interval '1 hour' FROM tasks WHERE id=$1`, [f.id]);
    return { ...f, managedRecovery, recover: options => f.resume({ managedRecovery, ...options }) };
  }

  it('受保护预约的验签 inspect 可交付原候选并幂等读回', async () => {
    const f = await fixture(); const { inspected } = await seedWorkspaceInspect(database(), f.id);
    await expect(f.recover()).resolves.toMatchObject({ status: 'completed', replay: false });
    await expect(f.recover()).resolves.toMatchObject({ status: 'completed', replay: true });
    const row = (await database().query('SELECT context FROM task_runs WHERE task_id=$1', [f.id])).rows[0];
    expect(row.context.coding_launch).toEqual(inspected);
    expect((await f.task()).result.ship_terminal.pending_criteria).toEqual([]);
    expect(await f.events('verified_merge_reconciled')).toHaveLength(1);
  });
  it.each([
    "DELETE FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",
    "INSERT INTO task_events(task_id,event_type,payload) SELECT task_id,event_type,payload FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",
    ...['task_id','new_run_id','claimed_by','claim_epoch','repo','branch','base_sha'].map(key =>
      `UPDATE task_events SET payload=jsonb_set(payload,'{manifest,${key}}',to_jsonb(${key === 'claim_epoch' ? "'2000-01-01T00:00:00Z'" : "'00000000-0000-4000-8000-000000000000'"}::text)) WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'`),
    "UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,run_id}',to_jsonb('00000000-0000-4000-8000-000000000000'::text)) WHERE task_id=$1",
    "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
    "UPDATE task_leases SET lease_until=NOW()-interval '1 minute' WHERE task_id=$1",
  ])('预约、回执或授权漂移不能交付 %s', async sql => {
    const f = await fixture(); await seedWorkspaceInspect(database(), f.id); await database().query(sql, [f.id]);
    await expect(f.recover()).rejects.toBeTruthy();
    expect((await f.task()).status).toBe('in_progress');
    expect(await f.events('verified_merge_reconciled')).toHaveLength(0);
  });

  it.each([
    "UPDATE tasks SET claimed_by='other' WHERE id=$1",
    "UPDATE tasks SET claimed_at=claimed_at+interval '1 second' WHERE id=$1",
    "UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb(gen_random_uuid()::text)) WHERE id=$1",
    "UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,exit_code}','2') WHERE task_id=$1",
    "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
    "UPDATE task_leases SET lease_until=NOW() WHERE task_id=$1",
  ])('验收外部读取期间身份或授权漂移不能提交 %s', async sql => {
    const f = await fixture(); await seedWorkspaceInspect(database(), f.id);
    await expect(f.recover({ readPr: async url => { await database().query(sql, [f.id]); return f.readPr(url); } }))
      .rejects.toBeTruthy();
    expect((await f.task()).status).toBe('in_progress');
    expect(await f.events('verified_merge_reconciled')).toHaveLength(0);
  });

  it.each([
    [{ rejected: true, lease: false }, 'needs_attention', 'VERIFIED_MERGE_GITHUB_MISMATCH'],
    [{ count: 10, lease: false }, 'needs_attention', 'DIRECTOR_RESULT_READ_REQUIRED'],
    [{ count: 0, lease: false }, 'needs_attention', 'LEASE_REQUIRED'],
    [{ count: 1 }, 'exited_pending_delivery', 'DIRECTOR_RESULT_READ_REQUIRED'],
  ])('查询已退出候选保留原状态及交付原因 %j', async (options, state, reason) => {
    const { id, task } = await fixture(options);
    const app = express();
    registerTaskReadRoutes(app, database());
    const before = await task();
    const detail = await request(app).get('/' + id).expect(200);
    const list = await request(app).get('/?status=in_progress').expect(200);
    const status = (await import('../../routes/status.js')).default;
    const filtered = await request(express().use(status)).get('/tasks?status=in_progress&task_type=codex_dev').expect(200);
    for (const row of [detail.body, ...[list, filtered].map(response => response.body.find(item => item.id === id))]) {
      expect(row).toMatchObject({ status: 'in_progress', managed_delivery: { state, worker_status: 'exited', reason,
        lease_valid: options.lease !== false, retry_exhausted: options.count === 10 } });
    }
    expect(await task()).toEqual(before);
  });

  it.each([
    [{ lease: false, count: 0 }, 'LEASE_REQUIRED'], [{ lease: false }, 'LEASE_REQUIRED'], [{ rejected: true }, 'REJECTED'], [{ count: 10 }, 'RETRY_LIMIT'],
  ])('显式和后台恢复都不能越过 %s', async (options, code) => {
    const { recover, resume, inspect, readPr, task } = await fixture(options);
    const before = await task();
    for (const attempt of [recover, resume]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_' + code });
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(readPr).not.toHaveBeenCalled();
    expect(await task()).toEqual(before);
  });

  it.each(['absent', 'active', 'expired', 'released', 'conflict', 'stopped', 'payload_stop', 'callback'])('运行权读回区分无租约和失权：%s', async situation => {
    const { id, fields } = await fixture({ count: 0, lease: false });
    const db = database();
    await db.query("UPDATE task_runs SET result='{}' WHERE task_id=$1", [id]);
    if (situation === 'active') await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id,claimed_by,claimed_at,NOW()+interval '1 hour' FROM tasks WHERE id=$1`, [id]);
    if (situation === 'expired') await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id,claimed_by,claimed_at,NOW()-interval '1 minute' FROM tasks WHERE id=$1`, [id]);
    if (situation === 'released') await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until,released_at)
      SELECT id,claimed_by,claimed_at,NOW()+interval '1 hour',NOW() FROM tasks WHERE id=$1`, [id]);
    if (situation === 'conflict') await db.query(`INSERT INTO task_leases(task_id,claimer,claimed_at,lease_until)
      SELECT id,'other',claimed_at,NOW()+interval '1 hour' FROM tasks WHERE id=$1`, [id]);
    if (situation === 'callback') await db.query('INSERT INTO callback_queue(task_id) VALUES($1)', [id]);
    if (situation === 'stopped') await db.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'stop_requested')", [id]);
    if (situation === 'payload_stop') await db.query("UPDATE tasks SET payload=payload||'{\"stop_requested\":true}'::jsonb WHERE id=$1", [id]);
    const worker = await import('../../execution-directory/coding-worker.js');
    const inspect = vi.spyOn(worker, 'inspectManagedCodingRun').mockResolvedValue({
      ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'running' });
    try {
      const app = express(); registerTaskReadRoutes(app, db);
      const { body } = await request(app).get('/' + id).expect(200);
      expect(body.managed_delivery.lease_status).toBe(['stopped', 'payload_stop', 'callback'].includes(situation) ? 'absent' : situation);
      expect(body.managed_delivery.execution_authority.state).toBe(['absent', 'active'].includes(situation) ? 'observed_running' : 'blocked');
      if (situation === 'absent') expect(body.managed_delivery.lease_valid).toBe(false);
      const runner = spawnSync('bash', ['-c', `source scripts/codex-bridge/coding-skill.sh
        TASK_ID=$1; BRANCH=$2; BOUND_RUN=$3; BOUND_OWNER=$4; BOUND_CLAIM='{}'
        TASK_SNAPSHOT=$(cat); require_runner_binding`, 'test', id, body.payload.branch,
        body.payload.current_run_id, body.claimed_by], { input: JSON.stringify(body), encoding: 'utf8' });
      expect(runner.status).toBe(['absent', 'active'].includes(situation) ? 0 : 1);
    } finally { inspect.mockRestore(); }
  });

  it('只有同一运行的签名核验通过才显示工作中', async () => {
    const { id, fields } = await fixture({ count: 0 });
    await database().query("UPDATE task_runs SET result='{}' WHERE task_id=$1", [id]);
    const worker = await import('../../execution-directory/coding-worker.js');
    const live = { ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'running' };
    const inspect = vi.spyOn(worker, 'inspectManagedCodingRun').mockResolvedValueOnce(live)
      .mockResolvedValueOnce({ ...live, run_id: id }).mockRejectedValueOnce(Error('offline'));
    const app = express();
    registerTaskReadRoutes(app, database());
    try {
      for (const state of ['working', 'unconfirmed', 'unconfirmed']) {
        const { body } = await request(app).get('/' + id).expect(200);
        expect(body.managed_delivery.state).toBe(state);
      }
    } finally {
      inspect.mockRestore();
    }
  });

  it('恢复入口要求内服鉴权、原身份和互斥的授权类型', async () => {
    const { createCodingMergeGateRouter } = await import('../../routes/coding-merge-gate.js');
    const { id, managedRecovery, task, events } = await fixture();
    const before = await task();
    const app = express().use(express.json()).use(createCodingMergeGateRouter({ pool: database() }));
    const body = { task_id: id, managed_recovery: managedRecovery };
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture-only');
    try {
      await request(app).post('/reconcile').send(body).expect(401);
      const post = payload => request(app).post('/reconcile').set('X-Internal-Token', 'fixture-only').send(payload);
      await post({ ...body, history: {} }).expect(400);
      for (const change of [{ claimer: 'other' }, { run_id: id }, { head_sha: '9'.repeat(40) },
        { claim_epoch: new Date(0).toISOString() }]) {
        await post({ ...body, managed_recovery: { ...managedRecovery, ...change } }).expect(409);
      }
      expect(await events('managed_delivery_recovery_attempt')).toHaveLength(0);
      expect(await events('managed_delivery_rejected')).toHaveLength(0);
      expect(await task()).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    "UPDATE task_leases SET lease_until=NOW() WHERE task_id=$1",
    "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
    "INSERT INTO callback_queue(task_id) VALUES($1)",
    "INSERT INTO task_runs(task_id,run_id,status) VALUES($1,gen_random_uuid()::text,'running')",
  ])('外部核验期间授权或运行变化时不得结单 %s', async sql => {
    const { recover, readPr, task } = await fixture();
    const before = await task();
    await expect(recover({ readPr: async url => {
      await database().query(sql, [before.result.ship_candidate.task_id]);
      return readPr(url);
    } })).rejects.toMatchObject({ code: expect.stringMatching(/^VERIFIED_MERGE_/) });
    expect(readPr).toHaveBeenCalledOnce();
    expect(await task()).toEqual(before);
  });

  it('旧进程仍在运行时不触发验收', async () => {
    const { recover, readPr, inspect } = await fixture();
    await expect(recover({ inspect: async input => ({ ...await inspect(input), status: 'running' }) }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_EXIT_UNCONFIRMED' });
    expect(readPr).not.toHaveBeenCalled();
  });

  it('内服请求验收原候选，重复提交只读回已有回执', async () => {
    const { createCodingMergeGateRouter } = await import('../../routes/coding-merge-gate.js');
    const { id, managedRecovery, resume, inspect, readPr } = await fixture();
    const app = express().use(express.json()).use(createCodingMergeGateRouter({
      pool: database(), reconcileMerge: options => resume(options),
    }));
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture-only');
    try {
      for (const replay of [false, true]) {
        const { body } = await request(app).post('/reconcile').set('X-Internal-Token', 'fixture-only')
          .send({ task_id: id, managed_recovery: managedRecovery }).expect(200);
        expect(body).toMatchObject({ status: 'completed', replay, receipt: { task_id: id, managed_recovery: managedRecovery } });
      }
      expect(inspect).toHaveBeenCalledOnce();
      expect(readPr).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
    "INSERT INTO task_runs(task_id,run_id,status) VALUES($1,gen_random_uuid()::text,'running')",
    "INSERT INTO callback_queue(task_id) VALUES($1)",
    "UPDATE task_runs SET result=jsonb_set(result,'{managed_coding_exit,observed_at}',to_jsonb((NOW()+interval '2 days')::text)) WHERE task_id=$1",
  ])('冲突或无效退出证据不能显示为待交付 %s', async sql => {
    const { id } = await fixture({ count: 0 });
    await database().query(sql, [id]);
    const app = express();
    registerTaskReadRoutes(app, database());
    const { body } = await request(app).get('/' + id).expect(200);
    expect(['needs_attention', 'unconfirmed']).toContain(body.managed_delivery.state);
  });

  it('旧回调迟到不能解除在途验收预约', async () => {
    const { id, legacy, recover, resume, inspect, events } = await fixture({ count: 0 });
    const db = database();
    await db.query("UPDATE task_runs SET result='{}' WHERE task_id=$1", [id]);
    let release, ready;
    const paused = new Promise(resolve => { ready = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const delayed = { connect: db.connect.bind(db), query: async (sql, params) => {
      if (sql.includes('INSERT INTO task_events') && params[1] === 'managed_delivery_deferred') {
        ready();
        await wait;
      }
      return db.query(sql, params);
    } };
    const callback = resume({ pool: delayed }).catch(error => error.code);
    await paused;
    await db.query('UPDATE task_runs SET result=$2 WHERE task_id=$1', [id, { managed_coding_exit: legacy }]);
    let late, second;
    const first = await recover({ inspect: async input => {
      release();
      late = await callback;
      second = await recover().catch(error => error.code);
      return inspect(input);
    } }).catch(error => error.code);
    expect(late).toBe('VERIFIED_MERGE_MANAGED_EXIT_PENDING');
    expect(await events('managed_delivery_recovery_attempt')).toHaveLength(1);
    expect(second).toBe('VERIFIED_MERGE_MANAGED_RETRY_PENDING');
    expect(first.status).toBe('completed');
  });

  it('只有本次验收的明确延期结果允许冷却后再验', async () => {
    const { id, recover, events } = await fixture();
    await expect(recover({ readPr: async () => { throw Error('offline'); } }))
      .rejects.toMatchObject({ code: 'VERIFIED_MERGE_GITHUB_UNAVAILABLE' });
    await expect(recover()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_RETRY_PENDING' });
    await database().query("UPDATE task_events SET created_at=NOW()-interval '3 minutes' WHERE task_id=$1", [id]);
    await expect(recover()).resolves.toMatchObject({ status: 'completed' });
    expect(await events('managed_delivery_recovery_attempt')).toHaveLength(2);
  });

  it('已预约但结果未知时，即使冷却期已过也只查证', async () => {
    const { id, managedRecovery, recover, inspect, task } = await fixture();
    await database().query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
      VALUES($1,'managed_delivery_recovery_attempt',$2,NOW()-interval '3 minutes')`,
    [id, { ...managedRecovery, retry: true, deferred_count: 1 }]);
    await expect(recover()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_RETRY_PENDING' });
    expect(inspect).not.toHaveBeenCalled();
    expect((await task()).status).toBe('in_progress');
  });

  it('预约后原租约过期应记录本次延期，原租约恢复并冷却后可以接续', async () => {
    const { id, recover, events, readPr } = await fixture({ count: 0 });
    await expect(recover({ readPr: async url => {
      await database().query('UPDATE task_leases SET lease_until=NOW() WHERE task_id=$1', [id]);
      return readPr(url);
    } })).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_LEASE_REQUIRED' });
    const [{ payload }] = await events('managed_delivery_recovery_attempt');
    expect(await events('managed_delivery_deferred')).toEqual([
      { payload: { code: 'VERIFIED_MERGE_MANAGED_LEASE_REQUIRED', attempt_id: payload.attempt_id } },
    ]);
    await database().query("UPDATE task_leases SET lease_until=NOW()+interval '1 hour' WHERE task_id=$1", [id]);
    await expect(recover()).rejects.toMatchObject({ code: 'VERIFIED_MERGE_MANAGED_RETRY_PENDING' });
    await database().query("UPDATE task_events SET created_at=NOW()-interval '3 minutes' WHERE task_id=$1", [id]);
    await expect(recover()).resolves.toMatchObject({ status: 'completed' });
  });

  it('并发接续仅验收一次，保留候选并读回交接', async () => {
    const { recover, task, events, inspect, verifyDirector } = await fixture();
    const before = await task();
    const results = await Promise.allSettled([recover(), recover()]);
    expect(results.some(r => r.value?.status === 'completed')).toBe(true);
    expect(inspect).toHaveBeenCalledOnce();
    expect(verifyDirector).toHaveBeenCalledOnce();
    expect(await events('managed_delivery_recovery_attempt')).toHaveLength(1);
    expect(await task()).toMatchObject({ status: 'completed', result: { ship_candidate: before.result.ship_candidate,
      handoff: { verdict: 'PASS' }, ship_terminal: { pending_criteria: [] } } });
  });
}
