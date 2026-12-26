import { isDeepStrictEqual } from 'node:util';
import { inspectManagedCodingRun } from '../execution-directory/coding-worker.js';
import { transaction } from '../execution-directory/store.js';
import { binding, identityFields } from './managed-coding-exit-identity.js';

const incident = {
  task_id: 'b825420c-1da0-41ff-b313-f620a9bc5a89',
  request_id: '8bbccccc-9c72-4470-878a-ccae8a63306c',
  run_id: '4f07362a-04b6-4ee0-9bc6-db91a0d31da9',
};
const payloadDigest = '4ceb628995b0c10789fc5f1c1951edd81fa87f024fedc5c105cff00236049ec9';
const selectionDigest = 'ccd0e623a1d63139e208badcadf33c6e070880d909fdefd9734829033c31c2e8';
const launchContextDigest = '53af0ab87d659fd0feaf1d4dcca9c2aab54d9f8adf806c2a15578bd561f1535c';

async function lockIncident(db) {
  const { rows } = await db.query(`
    SELECT t.id,t.task_type,t.executor_kind,t.status,t.claimed_by,t.claimed_at::text AS claimed_at,t.payload,t.result,
      r.id AS task_run_id,r.context->'coding_launch' AS coding_launch,w.id AS routing_receipt_id
    FROM tasks t
    JOIN task_runs r ON r.task_id=t.id AND r.run_id=$2
    JOIN work_routing_receipts w ON w.task_id=t.id AND w.id::text=t.payload->>'routing_receipt_id'
    WHERE t.id=$1 AND t.claimed_by='brain-tick-7' AND t.claimed_at='2026-12-26 01:58:48.309814+00'
      AND t.area_id='bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358' AND t.project_id='b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1'
      AND t.completed_at IS NULL AND t.blocked_reason IS NULL AND t.assigned_to IS NULL
      AND t.pr_url IS NULL AND t.pr_status IS NULL AND t.review_status='pending'
      AND t.result-'coding_pathway_selection'='{}'::jsonb
      AND encode(sha256(convert_to(t.payload::text,'UTF8')),'hex')=$3
      AND encode(sha256(convert_to((t.result->'coding_pathway_selection')::text,'UTF8')),'hex')=$4
      AND r.id='d3f5e2c0-0f39-4fb9-a3b4-484767be13d9' AND r.status='running' AND r.ended_at IS NULL
      AND r.started_at='2026-12-26 01:58:48.554246+00'
      AND encode(sha256(convert_to(r.context::text,'UTF8')),'hex')=$5
      AND w.source='api' AND w.source_id='director:'||t.area_id::text||':'||t.project_id::text||':'||$6
      AND w.repo='cecelia' AND w.work_kind='coding_mutation' AND w.canonical_task_type=t.task_type
      AND w.orchestrator='codex-bridge'
    FOR UPDATE OF t,r,w NOWAIT`,
  [incident.task_id, incident.run_id, payloadDigest, selectionDigest, launchContextDigest, incident.request_id]);
  return rows.length === 1 ? rows[0] : null;
}

export async function recoverDirectorActor(pool, input) {
  if (!isDeepStrictEqual(input, incident)) throw new TypeError('director_actor_input_invalid');
  return transaction(pool, async db => {
    const task = await lockIncident(db);
    const identity = binding(task);
    if (!identity) return null;
    const inspection = await inspectManagedCodingRun({ pool: db, ...identity });
    if (inspection?.schema_version !== 'fleet-coding-inspect/v1' || inspection.status !== 'running'
      || !identityFields.every(key => inspection[key] === identity[key])) return null;

    const changed = await db.query(`
      UPDATE tasks t SET result=jsonb_set(result,'{coding_pathway_selection,actor}',to_jsonb(claimed_by),false),
        updated_at=clock_timestamp()
      WHERE t.id=$1
        AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=t.id AND run_id IS DISTINCT FROM $2)
        AND NOT EXISTS (SELECT 1 FROM work_routing_receipts WHERE supersedes_receipt_id=$3)
        AND NOT EXISTS (SELECT 1 FROM task_leases WHERE task_id=t.id AND released_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM callback_queue WHERE task_id=t.id AND processed_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM projection_commands WHERE entity_id=t.id AND entity_type='tasks'
          AND command_type='cancel_requested')
        AND NOT EXISTS (SELECT 1 FROM task_events WHERE task_id=t.id AND event_type IN
          ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped','director_actor_recovered'))
      RETURNING claimed_by`, [task.id, incident.run_id, task.routing_receipt_id]);
    if (!changed.rowCount) return null;
    const record = { ...incident, task_run_id: task.task_run_id, routing_receipt_id: task.routing_receipt_id,
      claimed_by: task.claimed_by, claimed_at: task.claimed_at, original_selection: task.result.coding_pathway_selection,
      coding_launch: task.coding_launch, inspection };
    const audit = await db.query(`
      INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'director_actor_recovered',$2) RETURNING id`,
    [task.id, record]);
    return { ...incident, actor: task.claimed_by, event_id: audit.rows[0].id };
  });
}
