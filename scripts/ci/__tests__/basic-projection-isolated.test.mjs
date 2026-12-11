import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushRegisteredRows } from '../../../packages/brain/src/lib/notion-projection-engine.js';

test('并发投影同一运行时只创建一个页面', async () => {
  let locked = false, posts = 0, entered, release;
  const row = { id: 'run', status: 'running', snapshot_updated_at: '2020-01-01', notion_id: null, notion_digest: null };
  const pool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async sql => {
        if (sql.includes('pg_try_advisory_lock')) {
          const acquired = !locked;
          if (acquired) locked = true;
          return { rows: [{ locked: acquired }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
          locked = false;
          return { rows: [{ unlocked: true }] };
        }
        if (sql.includes('SELECT id FROM')) return { rows: [{ id: row.id }] };
        return { rows: [] };
      },
      release() {},
    }),
  };
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const notionReq = async () => { posts++; entered(); await gate; return { id: 'page' }; };
  const push = () => pushRegisteredRows(pool, 'test', {
    table: 'task_runs', dbId: 'test', rows: [row], snapshotGuard: true,
    buildProps: r => ({ status: r.status }), notionReq,
  });
  const first = push();
  await ready;
  const second = push();
  await Promise.race([second, new Promise(resolve => setTimeout(resolve, 250))]);
  release();
  await Promise.all([first, second]);
  assert.equal(posts, 1);
});
