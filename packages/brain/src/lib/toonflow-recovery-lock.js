import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const { matchesToonflowCodingPayload } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RESERVATION_KIND = 'toonflow_shipping_recovery_reservation';
const blocked = code => ({ status: 'blocked', code });
const changed = () => blocked('TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED');

async function lockOriginalRows(client, taskId, runId) {
  const { rows: [task] } = await client.query(`
    SELECT * FROM tasks WHERE id=$1 AND status='failed' AND claimed_by IS NULL
      AND task_type='codex_dev' AND executor_kind='external-worker'
      AND payload->>'current_run_id'=$2
    FOR UPDATE NOWAIT`, [taskId, runId]);
  if (!task || task.payload.work_kind !== 'coding_mutation' || !matchesToonflowCodingPayload(task.payload)
    || task.result?.ship_terminal) return null;

  const { rows: [oldRun] } = await client.query(`
    SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2
      AND status IN ('failed', 'timeout') AND isfinite(ended_at)
    FOR UPDATE NOWAIT`, [taskId, runId]);
  return oldRun ? { task, oldRun } : null;
}

// Serializes inspection and any future protected reservation by task, across
// all requested replacement heads. Only a trusted caller may supply proceed.
// The caller must revalidate the locked receipt, scope, action authorization
// and signed acceptance before it can write. This primitive performs no write.
export async function withUnreservedToonflowRecovery(pool, request, proceed) {
  const { task_id: taskId, run_id: runId } = request ?? {};
  if (typeof taskId !== 'string' || !UUID.test(taskId) || typeof runId !== 'string' || !UUID.test(runId)) return changed();
  const client = await pool.connect();
  let entered = false;
  let brokenClient;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const original = await lockOriginalRows(client, taskId, runId);
    let result = changed();
    if (original) {
      const { rowCount } = await client.query('SELECT 1 FROM action_receipts WHERE action_id=$1 AND kind=$2 LIMIT 1', [
        taskId, RESERVATION_KIND,
      ]);
      if (rowCount) {
        result = blocked('TOONFLOW_RECOVERY_ALREADY_RESERVED');
      } else {
        entered = true;
        result = await proceed({ client, ...original });
      }
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      brokenClient = rollbackError;
      throw new AggregateError([error, rollbackError], 'Toonflow recovery lock rollback failed');
    }
    if (!entered && error?.code === '55P03') return blocked('TOONFLOW_RECOVERY_BUSY');
    throw error;
  } finally {
    client.release(brokenClient);
  }
}
