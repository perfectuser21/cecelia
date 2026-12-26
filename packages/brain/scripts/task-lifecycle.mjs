import { parseArgs } from 'node:util';
import pg from 'pg';
import { DB_DEFAULTS } from '../src/db-config.js';
import { inspectLifecycle, reconcileLifecycle } from '../src/lib/task-lifecycle.js';

const { values } = parseArgs({
  options: {
    queued: { type: 'boolean' }, type: { type: 'string' }, id: { type: 'string' }, apply: { type: 'boolean' },
    version: { type: 'string' }, actor: { type: 'string' }, reason: { type: 'string' },
  },
});
const { id, type, queued, apply, version, actor, reason } = values;
if (!process.env.DB_NAME || (apply
  ? (queued || !id || type !== undefined || !/^\d+$/.test(version) || !actor?.trim() || !reason?.trim())
  : [version, actor, reason].some(value => value !== undefined))) {
  throw Error('请显式设置 DB_NAME。查询 [--queued] [--type 类型] [--id UUID]，单笔修复 --apply --id UUID --version 行版本 --actor 操作人 --reason 原因');
}
const pool = new pg.Pool({ ...DB_DEFAULTS, max: 1 });
try {
  if (apply) {
    const receipt = await reconcileLifecycle(pool, { id, rowVersion: Number(version), actor, reason });
    process.stdout.write(JSON.stringify(receipt) + '\n');
  } else {
    const db = await pool.connect();
    let rows;
    try {
      await db.query('BEGIN READ ONLY');
      rows = await inspectLifecycle(db, { id, type, queued });
      await db.query('COMMIT');
    } finally {
      db.release(true);
    }
    const counts = Object.create(null);
    const summary = { wait_reason: {}, disposition: {}, dispatch: {}, reason: {} };
    const owners = Object.create(null);
    for (const row of rows) {
      for (const [key, totals] of Object.entries(summary)) {
        totals[row[key]] = (totals[row[key]] ?? 0) + 1;
      }
      const owner = row.evidence.claimed_by ?? row.evidence.claimer;
      if (owner) owners[owner] = (owners[owner] ?? 0) + 1;
      const groups = counts[row.task_type] ??= Object.create(null);
      groups[row.group] = (groups[row.group] ?? 0) + 1;
    }
    process.stdout.write(JSON.stringify({ counts, summary, owners, rows }, null, 2) + '\n');
  }
} finally {
  await pool.end();
}
