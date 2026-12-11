import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields, load } from './managed-coding-exit-identity.js';

export async function reconcileManagedCodingExit({ pool, taskId }, {
  inspect, finishRun, emit, transaction, finalizeTask,
} = {}) {
  const task = await load(pool, taskId);
  const identity = binding(task);
  if (!identity) return { status: 'unconfirmed' };
  let receipt;
  try {
    const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
    receipt = await inspectRun({ pool, ...identity });
  } catch { return { status: 'unconfirmed' }; }
  if (receipt?.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !Number.isInteger(receipt.exit_code) || receipt.exit_code === 0
    || !identityFields.every(key => receipt[key] === identity[key])) return { status: 'unconfirmed' };
  const transact = transaction ?? (await import('../execution-directory/store.js')).transaction;
  const finish = finishRun ?? (await import('./task-run.js')).finishRun;
  const finalize = finalizeTask ?? (await import('./task-terminal.js')).finalizeTask;
  const emitRunEvent = emit ?? (await import('../event-bus.js')).emit;
  const events = [];
  const result = await transact(pool, async db => {
    const current = await load(db, taskId, true);
    if (!current || !isDeepStrictEqual(binding(current), identity)
      || current.claimed_by !== task.claimed_by || current.claimed_at !== task.claimed_at
      || !isDeepStrictEqual(current.payload, task.payload)
      || !isDeepStrictEqual(current.result, task.result)) return { status: 'changed' };
    const record = { ...identity, claimed_by: task.claimed_by, claimed_at: task.claimed_at,
      exit_code: receipt.exit_code, signal: receipt.signal ?? null,
      observed_at: new Date().toISOString(), retry_safe: false };
    const finished = await finish({ runId: identity.run_id, status: 'failed', exitCode: receipt.exit_code,
      error: 'managed_coding_worker_exited', result: { managed_coding_exit: record } },
    { pool: db, strict: true, emit: async (...args) => { events.push(args); } });
    if (!finished.updated) throw new Error('managed_coding_exit_run_changed');
    const updated = await finalize(db, taskId, 'failed', {
      onlyIfStatus: 'in_progress', relay: false,
      where: { sql: "executor_kind='external-worker' AND claimed_by=$1 AND claimed_at=$2::timestamptz AND payload->>'current_run_id'=$3",
        params: [task.claimed_by, task.claimed_at, identity.run_id] },
      set: { error_message: 'managed_coding_worker_exited', completed_at: 'now' },
      mergeResult: { managed_coding_exit: record },
    });
    if (updated.rowCount !== 1) throw new Error('managed_coding_exit_task_changed');
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)", [taskId, record]);
    return { status: 'failed' };
  });
  for (const event of events) await emitRunEvent(...event);
  return result;
}
