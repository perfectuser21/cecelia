import { isDeepStrictEqual } from 'node:util';

const identityFields = ['task_id', 'run_id', 'repo', 'branch', 'machine_id', 'account_id'];

function binding(task) {
  const launch = task?.coding_launch;
  if (task?.task_type !== 'codex_dev' || task.status !== 'in_progress'
    || task.executor_kind !== 'external-worker' || !task.claimed_by || !task.claimed_at
    || task.result?.ship_candidate || launch?.schema_version !== 'fleet-coding-start/v1'
    || !['accepted', 'already_accepted'].includes(launch.status)
    || launch.task_id !== task.id || launch.run_id !== task.payload?.current_run_id
    || launch.branch !== task.payload?.branch
    || ![launch.repo, `https://github.com/${launch.repo}`].includes(task.payload?.base_repo)
    || launch.machine_id !== 'us-mac-m4' || !/^team[1-6]$/.test(launch.account_id ?? '')) return null;
  return Object.fromEntries(identityFields.map(key => [key, launch[key]]));
}

async function load(pool, taskId, lock = false) {
  const { rows } = await pool.query(`
    SELECT t.id,t.task_type,t.status,t.executor_kind,t.claimed_by,t.claimed_at::text AS claimed_at,
      t.payload,t.result,r.context->'coding_launch' AS coding_launch
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND r.status='running' AND r.ended_at IS NULL${lock ? ' FOR UPDATE OF t, r' : ''}`, [taskId]);
  return rows.length === 1 ? rows[0] : null;
}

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

export function createManagedCodingExitReaper({ reconcile = reconcileManagedCodingExit } = {}) {
  let cursor = null;
  return async pool => {
    const { rows } = await pool.query(`
      SELECT id, claimed_at::text AS claimed_at FROM tasks
      WHERE task_type='codex_dev' AND status='in_progress' AND executor_kind='external-worker'
        AND payload->'map_scope' @> '["toonflow_managed_coding"]'::jsonb
        AND payload->>'current_run_id' IS NOT NULL AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL
        AND NOT COALESCE(result ? 'ship_candidate', false)
        AND claimed_at < NOW() - interval '2 minutes'
        AND ($1::timestamptz IS NULL OR (claimed_at,id) > ($1::timestamptz,$2::uuid))
      ORDER BY claimed_at ASC,id ASC LIMIT 10`, [cursor?.claimed_at ?? null, cursor?.id ?? null]);
    cursor = rows.length === 10 ? rows.at(-1) : null;
    for (const row of rows) {
      try { await reconcile({ pool, taskId: row.id }); }
      catch (error) { console.warn('[managed-coding-exit] reconcile failed:', error.message); }
    }
  };
}
