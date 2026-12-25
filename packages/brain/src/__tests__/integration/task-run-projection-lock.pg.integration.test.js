import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { pushRegisteredRows } from '../../lib/notion-projection-engine.js';
import { pool, v1, snapshot } from './task-run-projection-fixture.js';

it('真实 PG：加锁响应丢失时销毁会话，不把仍持锁的连接返池', async () => {
  await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)', [randomUUID(),'running',v1]);
  const row = await snapshot();
  const witness = await pool.connect();
  const notionReq = vi.fn(async () => { throw Error('must not reach Notion'); });
  let lostPid, acquired, key;
  const unstablePool = {
    query: (...args) => pool.query(...args),
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      client.query = async (...args) => {
        const result = await query(...args);
        if (args[0].includes('pg_try_advisory_lock')) {
          lostPid = client.processID;
          key = args[1][0];
          acquired = result.rows[0].locked;
          throw Error('synthetic lost lock response');
        }
        return result;
      };
      return client;
    },
  };
  try {
    const stat = await pushRegisteredRows(unstablePool,'fake',{
      table:'task_runs',dbId:'fake',rows:[row],snapshotGuard:true,
      buildProps:r=>({status:r.status}),notionReq,
    });
    expect(acquired).toBe(true);
    expect(stat.failed).toBe(1);
    expect(notionReq).not.toHaveBeenCalled();
    expect(pool.totalCount).toBe(1);
    expect(pool.idleCount).toBe(0);
    expect(lostPid).toBeGreaterThan(0);
    await expect.poll(async () => {
      const active = await witness.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [lostPid]);
      return active.rowCount;
    }).toBe(0);
    const result = await witness.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',[key]);
    expect(result.rows[0].locked).toBe(true);
    await witness.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))',[key]);
  } finally { witness.release(); }
});
