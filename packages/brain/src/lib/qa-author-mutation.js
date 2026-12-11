import { hasBoundQaAuthor } from './qa-author-liveness.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';

async function guardQaAuthorMutation(pool, task, operation) {
  if (task.task_type !== 'codex_test_gen' || !task.payload?.registered_qa_author) return null;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT id FROM tasks WHERE id=$1 FOR SHARE', [task.parent_task_id]);
    await db.query('SELECT id FROM work_routing_receipts WHERE id::text=$1 FOR UPDATE', [task.payload.routing_receipt_id]);
    const result = await hasBoundQaAuthor(db, task) ? { rowCount: 0 } : await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function queryWithQaGuard(pool, task, sql, params) {
  return await guardQaAuthorMutation(pool, task, db => db.query(sql, params)) ?? await pool.query(sql, params);
}

export async function finalizeWithQaGuard(pool, task, status, options) {
  const guarded = await guardQaAuthorMutation(pool, task, db => finalizeTask(db, task.id, status, { ...options, relay: false }));
  if (guarded === null) return finalizeTask(pool, task.id, status, options);
  if (guarded.rowCount > 0) await afterTerminalTransition(pool, task.id, status);
  return guarded;
}
