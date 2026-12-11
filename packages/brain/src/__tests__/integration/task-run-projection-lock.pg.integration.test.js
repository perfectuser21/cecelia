import { expect, it } from 'vitest';
import { pushRegisteredRows } from '../../lib/notion-projection-engine.js';
import { pool, v1, snapshot } from './task-run-projection-fixture.js';

it('真实 PG：加锁响应丢失时销毁会话，不把仍持锁的连接返池', async () => {
  await pool.query('INSERT INTO task_runs (id,status,updated_at) VALUES ($1,$2,$3)', ['run','running',v1]);
  const row = await snapshot();
  const witness = await pool.connect();
  const unstablePool = {
    query: (...args) => pool.query(...args),
    async connect() {
      const client = await pool.connect();
      const query = client.query.bind(client);
      client.query = async (...args) => {
        const result = await query(...args);
        if (args[0].includes('pg_try_advisory_lock')) throw Error('synthetic lost lock response');
        return result;
      };
      return client;
    },
  };
  const key = 'notion-projection:task_runs:run';
  try {
    const stat = await pushRegisteredRows(unstablePool,'fake',{
      table:'task_runs',dbId:'fake',rows:[row],snapshotGuard:true,
      buildProps:r=>({status:r.status}),notionReq:async()=>{throw Error('must not reach Notion');},
    });
    expect(stat.failed).toBe(1);
    const result = await witness.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',[key]);
    expect(result.rows[0].locked).toBe(true);
    await witness.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))',[key]);
  } finally { witness.release(); }
});
