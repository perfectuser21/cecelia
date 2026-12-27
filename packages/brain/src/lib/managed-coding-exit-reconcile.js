import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields, load } from './managed-coding-exit-identity.js';

export async function reconcileManagedCodingExit({ pool, taskId }, {
  inspect, finishRun, emit, transaction, reconcileMerge,
} = {}) {
  const task = await load(pool, taskId);
  const identity = binding(task, { allowCandidate: true });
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
  const emitRunEvent = emit ?? (await import('../event-bus.js')).emit;
  const events = [];
  let freshExit;
  const result = await transact(pool, async db => {
    const current = await load(db, taskId, true);
    if (!current || !isDeepStrictEqual(binding(current, { allowCandidate: true }), identity)
      || current.claimed_by !== task.claimed_by || current.claimed_at !== task.claimed_at
      || !isDeepStrictEqual(current.payload, task.payload)
      || !isDeepStrictEqual(current.result, task.result)) return { status: 'changed' };
    const record = { ...identity, schema_version: receipt.schema_version, status: receipt.status,
      claimed_by: task.claimed_by, claimed_at: task.claimed_at,
      exit_code: receipt.exit_code, signal: receipt.signal ?? null,
      observed_at: new Date().toISOString(), retry_safe: false };
    const pendingDelivery = Boolean(current.result?.ship_candidate);
    if (pendingDelivery) {
      const { recordPendingCodingExit } = await import('./task-run.js');
      await recordPendingCodingExit(db, record);
      freshExit = { launch: current.coding_launch, receipt: record, candidate: current.result.ship_candidate };
    } else {
      const finished = await finish({ runId: identity.run_id, status: 'failed', exitCode: receipt.exit_code,
        artifacts: current.artifacts, error: 'managed_coding_worker_exited', result: { managed_coding_exit: record } },
      { pool: db, strict: true, emit: async (...args) => { events.push(args); } });
      if (!finished.updated) throw new Error('managed_coding_exit_run_changed');
    }
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)", [taskId, record]);
    return { status: pendingDelivery ? 'released' : 'failed' };
  });
  for (const event of events) await emitRunEvent(...event);
  if (result.status === 'released' && task.payload?.director_request === true) {
    const reconcile = reconcileMerge ?? (await import('./verified-merge-reconciliation.js')).reconcileVerifiedMerge;
    try {
      const delivery = await reconcile({ pool, taskId, managedDelivery: true, freshExit });
      return { ...result, delivery };
    } catch (error) {
      return { ...result, delivery: { status: 'deferred', reason: error.code ?? 'VERIFIED_MERGE_MANAGED_UNAVAILABLE' } };
    }
  }
  return result;
}
