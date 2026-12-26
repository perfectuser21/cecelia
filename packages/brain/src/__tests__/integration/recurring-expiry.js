import { expect, vi } from 'vitest';

export async function checkExpiry(pool, job) {
  const now = new Date('2026-10-04T01:00:00Z');
  const raiseFn = vi.fn();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('UPDATE recurring_tasks SET is_active=false');
    const { rows: [plan] } = await db.query(`INSERT INTO recurring_tasks
      (title,task_type,cron_expression,is_active,last_run_at,last_run_status,next_run_at)
      VALUES ('过期样例','script_run','0 9 * * *',true,$1,'created',$1::timestamptz+interval '1 day') RETURNING id`, [now]);
    const add = async (title, payload = {}, owner = null) => (await db.query(
      `INSERT INTO tasks(title,task_type,status,trigger_source,payload,claimed_by)
       VALUES ($1,'script_run','queued','recurring',$2,$3) RETURNING id`,
      [title, { recurring_task_id: plan.id, recurring_slot: title, expires_at: now, ...payload }, owner])).rows[0].id;
    const read = async id => (await db.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
    const retry = await add('重试', {
      recurring_slot: now, script_run_id: null, script_reservation_id: 'old', script_managed: true,
      script_attempts: [{ run_id: 'prior', error: 'script_exit_3', exit_code: 3 }], next_run_at: '2026-10-04T02:00:00Z',
    });
    const fresh = await add('未派');
    const owned = await add('已领', {}, 'tick');
    const running = await add('在途', { script_run_id: 'active' });
    const settled = { run_id: 'stale', error: 'script_exit_4', exit_code: 4, ended_at: now };
    const stale = await add('旧运行残留', { script_attempts: [settled], script_run_id: null });
    await db.query("INSERT INTO task_runs(task_id,run_id,started_at) VALUES ($1,'stale',$2)", [stale, now]);
    const activeRun = await add('运行中', { script_attempts: [{ ...settled, run_id: 'earlier' }] });
    await db.query("INSERT INTO task_runs(task_id,run_id,started_at) VALUES ($1,'live',$2)", [activeRun, now]);
    const dispatched = await add('派发过');
    await db.query("INSERT INTO dispatch_events(task_id,event_type) VALUES ($1,'dispatched')", [dispatched]);
    await db.query("UPDATE tasks SET claimed_at=now(), error_message='launch_failed' WHERE id=$1", [dispatched]);
    const result = await job(db, { now, raiseFn });
    expect.soft(result).toMatchObject({ expired: 4, errors: 0 });
    expect.soft(await read(owned)).toMatchObject({ status: 'queued' });
    expect.soft(await read(running)).toMatchObject({ status: 'queued' });
    expect(await read(stale)).toMatchObject({ status: 'cancelled', blocked_reason: 'attempted_expired', error_message: 'script_exit_4' });
    expect(await read(activeRun)).toMatchObject({ status: 'queued' });
    expect(await read(dispatched)).toMatchObject({
      status: 'cancelled', blocked_reason: 'attempted_expired', error_message: 'launch_failed',
      status_history: expect.arrayContaining([expect.objectContaining({ source: 'recurring_attempted_expired' })]),
    });
    expect(await read(fresh)).toMatchObject({ status: 'cancelled', blocked_reason: 'unclaimed_expired' });
    expect(await read(retry)).toMatchObject({ status: 'cancelled', blocked_reason: 'attempted_expired', error_message: 'script_exit_3' });
    expect(raiseFn).toHaveBeenCalledWith('P2', 'recurring_instance_expired', expect.stringContaining('未派发 1 张，尝试后过期 3 张'));
    const { syncRecurringLedger } = await import('../../ops-alarm-ledger.js');
    const { buildAlarmsPayload } = await import('../../routes/agent-ops.js');
    const alarm = async () => {
      await syncRecurringLedger(db, now);
      return (await buildAlarmsPayload(db)).alarms.find(a => a.name === '过期样例');
    };
    const attempted = { last_state: 'attempted_expired', last_status: '尝试后过期', last_success_at: null };
    expect(await alarm()).toMatchObject(attempted);
    await db.query(`UPDATE tasks SET blocked_reason='unclaimed_expired', error_message='unclaimed_expired' WHERE id=$1`, [retry]);
    expect(await alarm()).toMatchObject(attempted);
    await db.query(`UPDATE tasks SET payload=payload || '{"script_attempts":[null,{}]}' WHERE id=$1`, [retry]);
    expect(await alarm()).toMatchObject({ last_state: 'expired', last_status: '未认领过期' });
    await db.query(`INSERT INTO task_runs(task_id,run_id,started_at,ended_at,status)
      VALUES ($1,'prior',$2,$2,'failed')`, [retry, now]);
    const original = await read(retry);
    expect(await alarm()).toMatchObject(attempted);
    expect(await read(retry)).toEqual(original);
    expect(await job(db, { now, raiseFn })).toMatchObject({ expired: 0, errors: 0 });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}

export async function checkConcurrentClaim(pool, job) {
  const owner = await pool.connect();
  const scheduler = await pool.connect();
  const { rows: [{ id }] } = await pool.query(`INSERT INTO tasks(title,status,trigger_source,payload)
    VALUES ('并发认领','queued','recurring','{"expires_at":"2026-10-03T00:00:00Z"}') RETURNING id`);
  try {
    await owner.query('BEGIN');
    await owner.query("UPDATE tasks SET claimed_by='runner',claimed_at=now() WHERE id=$1", [id]);
    const pending = job(scheduler, { now: new Date('2026-10-04T01:00:00Z'), raiseFn: vi.fn() });
    await vi.waitFor(async () => {
      const { rows: [r] } = await owner.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting', [scheduler.processID]);
      expect(r.waiting).toBe(true);
    }, { timeout: 5000 });
    await owner.query('COMMIT');
    expect(await pending).toMatchObject({ errors: 0, expired: 0 });
    expect((await pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1', [id])).rows[0])
      .toEqual({ status: 'queued', claimed_by: 'runner' });
  } finally {
    await owner.query('ROLLBACK');
    await pool.query('DELETE FROM tasks WHERE id=$1', [id]);
    owner.release();
    scheduler.release();
  }
}
