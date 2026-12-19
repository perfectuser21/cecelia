import { expect, it } from 'vitest';
import { pushRegisteredRows } from '../../lib/notion-projection-engine.js';
import { pool, v1, v2, snapshot } from './task-run-projection-fixture.js';

it('真实 PG：旧快照的 stale 错误不能把新状态标记为已同步', async () => {
  await pool.query('INSERT INTO task_runs (id,status,updated_at,notion_id) VALUES ($1,$2,$3,$4)', ['run','running',v1,'page']);
  const row = await snapshot();
  const stat = await pushRegisteredRows(pool,'fake',{table:'task_runs',dbId:'fake',rows:[row],snapshotGuard:true,
    buildProps:r=>({status:r.status}),isStaleRelationError:()=>true,notionReq:async()=>{
      await pool.query('UPDATE task_runs SET status=$1,updated_at=$2 WHERE id=$3',['success',v2,'run']);
      throw Error('stale relation');
    }});
  expect(stat.failed).toBe(1);
  expect((await snapshot()).notion_synced_at).toBeNull();
});
