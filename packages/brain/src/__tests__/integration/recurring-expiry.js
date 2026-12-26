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
    const result = await job(db, { now, raiseFn });
    expect.soft(result).toMatchObject({ expired: 2, errors: 0 });
    expect.soft(await read(owned)).toMatchObject({ status: 'queued' });
    expect.soft(await read(running)).toMatchObject({ status: 'queued' });
    expect(await read(fresh)).toMatchObject({ status: 'cancelled', blocked_reason: 'unclaimed_expired' });
    expect(await read(retry)).toMatchObject({ status: 'cancelled', blocked_reason: 'attempted_expired', error_message: 'script_exit_3' });
    expect(await job(db, { now, raiseFn })).toMatchObject({ expired: 0, errors: 0 });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}
