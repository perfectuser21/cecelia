import { randomUUID } from 'node:crypto';
import { afterTerminalTransitionConfirmed } from './task-terminal.js';

const DEFAULT_TIMEOUT_SECONDS = 300;
const SWEEP_CONCURRENCY = 4;

// A committed executing record is never eligible for another delivery.
async function claim(pool, taskId, kind) {
  const token = randomUUID();
  const { rows } = await pool.query(`UPDATE tasks SET result=jsonb_set(result,
      ARRAY['agent_api_skill_delivery',$2],
      result->'agent_api_skill_delivery'->$2 || jsonb_build_object(
        'state','executing','token',$3::text,'started_at_epoch',extract(epoch from clock_timestamp()))),
      updated_at=NOW()
    WHERE id=$1 AND result->'agent_api_skill_delivery'->$2->>'state'='pending'
      AND ($2 <> 'task' OR result->'agent_api_skill_delivery'->'run'->>'state' = 'delivered')
    RETURNING result->'agent_api_skill_delivery'->$2 AS delivery`, [taskId, kind, token]);
  return rows[0] ? { ...rows[0].delivery, token } : null;
}

async function finish(pool, taskId, kind, token, state) {
  await pool.query(`UPDATE tasks SET result=jsonb_set(result,
      ARRAY['agent_api_skill_delivery',$2,'state'],to_jsonb($4::text)), updated_at=NOW()
    WHERE id=$1 AND result->'agent_api_skill_delivery'->$2->>'state'='executing'
      AND result->'agent_api_skill_delivery'->$2->>'token'=$3`, [taskId, kind, token, state]);
}

/** The normal event bus and terminal hook swallow errors, so they cannot confirm delivery. */
export async function dispatchAgentApiSkillDelivery(pool, taskId, options = {}) {
  const errors = [];
  for (const kind of ['run', 'task']) {
    const delivery = await claim(pool, taskId, kind);
    if (!delivery) continue;
    let confirmed = false;
    let timer;
    try {
      const invoke = async () => {
        if (kind === 'run') {
          const emit = options.emit ?? (await import('../event-bus.js')).emitConfirmed;
          const event = delivery.event;
          const receipt = await emit(event.eventType, event.source, event.payload);
          return receipt?.delivered === true;
        }
        const hook = options.afterTerminalTransition ?? afterTerminalTransitionConfirmed;
        const receipt = await hook(pool, taskId, delivery.status);
        return receipt?.delivered === true;
      };
      const timeoutSeconds = Math.max(1, Number.isFinite(options.timeoutSeconds) ? options.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS);
      confirmed = await Promise.race([invoke(), new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeoutSeconds * 1000);
        timer.unref?.();
      })]);
    } catch {
      // A thrown error can happen after the side effect, so this is not retryable.
    }
    finally { clearTimeout(timer); }
    await finish(pool, taskId, kind, delivery.token, confirmed ? 'delivered' : 'uncertain');
    if (!confirmed) errors.push(kind === 'run' ? 'run_finished_emit_failed' : 'terminal_hook_failed');
  }
  return errors;
}

/** Bounded recovery: stale executions become visible, never pending again. */
export async function sweepAgentApiSkillDeliveries(pool, options = {}) {
  const limit = Math.max(1, Math.min(100, Number.isInteger(options.limit) ? options.limit : 20));
  const timeout = Math.max(1, Number.isFinite(options.timeoutSeconds) ? options.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS);
  const { rows } = await pool.query(`SELECT id FROM tasks
    WHERE result ? 'agent_api_skill_delivery' AND (
      result->'agent_api_skill_delivery'->'run'->>'state'='pending' OR
      (result->'agent_api_skill_delivery'->'task'->>'state'='pending' AND
       result->'agent_api_skill_delivery'->'run'->>'state'='delivered') OR
      (result->'agent_api_skill_delivery'->'run'->>'state'='executing' AND
       jsonb_typeof(result->'agent_api_skill_delivery'->'run'->'started_at_epoch')='number' AND
       (result->'agent_api_skill_delivery'->'run'->>'started_at_epoch')::numeric < extract(epoch from clock_timestamp())-$2) OR
      (result->'agent_api_skill_delivery'->'task'->>'state'='executing' AND
       jsonb_typeof(result->'agent_api_skill_delivery'->'task'->'started_at_epoch')='number' AND
       (result->'agent_api_skill_delivery'->'task'->>'started_at_epoch')::numeric < extract(epoch from clock_timestamp())-$2))
    ORDER BY updated_at,id LIMIT $1`, [limit, timeout]);
  let next = 0;
  let firstError;
  async function worker() {
    while (next < rows.length) {
      const { id } = rows[next++];
      try {
        for (const kind of ['run', 'task']) {
          await pool.query(`UPDATE tasks SET result=jsonb_set(result,
          ARRAY['agent_api_skill_delivery',$2,'state'],to_jsonb('uncertain'::text)), updated_at=NOW()
        WHERE id=$1 AND result->'agent_api_skill_delivery'->$2->>'state'='executing'
          AND jsonb_typeof(result->'agent_api_skill_delivery'->$2->'started_at_epoch')='number'
          AND (result->'agent_api_skill_delivery'->$2->>'started_at_epoch')::numeric < extract(epoch from clock_timestamp())-$3`,
          [id, kind, timeout]);
        }
        await dispatchAgentApiSkillDelivery(pool, id, options);
      } catch (error) {
        firstError ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, rows.length) }, () => worker()));
  if (firstError) throw firstError;
  return rows.length;
}
