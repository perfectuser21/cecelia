import { loadFoundationTask, validateMachineRequest } from './claim.js';
import { requireFoundation, UUID } from './contracts.js';
import { foundationTransaction } from './registry.js';

const actions = new Set(['start', 'delivered', 'fail']);
const source = 'native_agent';

export async function reportFoundationActivityProgress(pool, taskId, input) {
  validateMachineRequest(input, ['machine_id', 'run_id', 'id', 'action']);
  const { machine_id, run_id, id, action } = input;
  requireFoundation(UUID.test(taskId) && typeof run_id === 'string' && UUID.test(run_id)
    && typeof id === 'string' && actions.has(action), 'foundation_activity_progress_invalid', 400);

  return foundationTransaction(pool, 'foundation-task:' + taskId, async db => {
    const { task, job } = await loadFoundationTask(db, taskId, input);
    requireFoundation(task.status === 'in_progress' && task.claimed_by === 'foundation:' + machine_id
      && job.execution_mode === 'native-parent' && job.run?.task_id === taskId && job.run.run_id === run_id
      && !task.result.foundation_agent_process && !task.result.foundation_reconciliation,
      'foundation_activity_progress_inactive');

    const activities = job.run.contract.activities;
    const events = Object.hasOwn(task.result, 'activity_events') ? task.result.activity_events : [];
    requireFoundation(Array.isArray(events) && events.length <= activities.length * 2,
      'foundation_activity_progress_conflict');

    let index = 0;
    let active = false;
    let replayed = false;
    const finalizer = activities.findIndex(activity => activity.runtime.phase === 'finalize');
    const indexFor = (key, action) => {
      if ((action === 'start') === active) return -1;
      if (activities[index]?.key === key && typeof key === 'string') return index;
      // The agent can end a source prefix and run the frozen finalizer. This is
      // telemetry only: no inferred deliveries or verdict for skipped work.
      if (!active && index > 0 && finalizer > index && activities[finalizer].key === key) return finalizer;
      return -1;
    };
    for (const event of events) {
      const next = indexFor(event?.id, event?.action);
      requireFoundation(event?.source === source && actions.has(event.action)
        && next !== -1 && (event.phase === undefined || next === finalizer && event.phase === 'finalize'),
        'foundation_activity_progress_conflict');
      if (event.id === id && event.action === action) replayed = true;
      active = event.action === 'start';
      index = next + (active ? 0 : 1);
    }

    if (!replayed) {
      const next = indexFor(id, action);
      requireFoundation(next !== -1, 'foundation_activity_progress_out_of_order');
      const event = { id, action, source, ...(next === finalizer ? { phase: 'finalize' } : {}) };
      await db.query("UPDATE tasks SET result=jsonb_set(result,'{activity_events}',$2::jsonb),updated_at=NOW() WHERE id=$1",
        [taskId, JSON.stringify([...events, event])]);
    }
    return { task_id: taskId, run_id, id, action, replayed };
  });
}
