import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import { identityFields, launchIdentity } from './managed-coding-exit-identity.js';
import { TERMINAL_STATUSES } from './task-status-transitions.js';
import { transaction } from '../execution-directory/store.js';
import { finishRun } from './task-run.js';

const candidates = `
  SELECT t.id,t.status,t.payload,t.result,t.claimed_by,t.claimed_at::text,
    r.run_id,r.context->'coding_launch' AS launch,r.result AS evidence,
    c.run_id AS current_id,c.context->'coding_launch' AS current_launch,
    ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')",{historical:true})} AS workspace_resume_inspect,
    ${workspaceInspectLaunchSql('t','c',"(c.context->'coding_launch')",{historical:true})} AS current_workspace_resume_inspect
  FROM task_runs r JOIN tasks t ON t.id=r.task_id
  JOIN task_runs c ON c.task_id=t.id AND c.run_id=t.payload->>'current_run_id'
  WHERE t.task_type='codex_dev' AND t.executor_kind='external-worker'
    AND r.status='running' AND r.ended_at IS NULL AND r.context ? 'coding_launch'
    AND (t.status=ANY($1::text[]) OR (r.run_id<>c.run_id AND r.started_at<c.started_at
      AND c.context ? 'coding_launch' AND (t.result->'ship_candidate' IS NULL
        OR t.result#>>'{ship_candidate,current_run_id}'=c.run_id)))`;

async function settle(pool, row, inspect, emit) {
  const identity = launchIdentity(row, row.run_id, row.launch,{allowWorkspaceInspect:row.workspace_resume_inspect===true});
  if (!identity || !launchIdentity(row, row.current_id, row.current_launch,{allowWorkspaceInspect:row.current_workspace_resume_inspect===true})) return;
  const inspectRun = inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  const receipt = await inspectRun({ pool, ...identity });
  if (receipt?.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !Number.isInteger(receipt.exit_code) || receipt.signal != null
    || !identityFields.every(key => receipt[key] === identity[key])) return;
  const prior = row.evidence?.managed_coding_exit;
  if (row.evidence?.exit_code != null && row.evidence.exit_code !== receipt.exit_code) return;
  if (prior && (prior.schema_version !== receipt.schema_version || prior.exit_code !== receipt.exit_code || prior.status !== 'exited'
    || !identityFields.every(key => prior[key] === identity[key]))) return;

  const events = [];
  await transaction(pool, async db => {
    const { rows } = await db.query(`${candidates} AND r.run_id=$2 FOR UPDATE OF t,r,c`,
      [TERMINAL_STATUSES, row.run_id]);
    if (!isDeepStrictEqual(rows[0], row)) return;
    const record = { ...identity, status: receipt.status, schema_version: receipt.schema_version,
      exit_code: receipt.exit_code, signal: null, observed_at: new Date().toISOString(), retry_safe: false };
    const finished = await finishRun({ runId: row.run_id, status: receipt.exit_code === 0 ? 'success' : 'failed',
      exitCode: receipt.exit_code, artifacts: row.evidence?.artifacts, result: { managed_coding_exit: prior ?? record } },
    { pool: db, strict: true, emit: async (...args) => { events.push(args); } });
    if (!finished.updated) throw Error('managed_coding_exit_run_changed');
    await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_settled',$2)",
      [row.id, record]);
  });
  for (const event of events) await (emit ?? (await import('../event-bus.js')).emit)(...event);
}

export function createPastRunReaper({ inspect, emit }) {
  let cursor = null;
  return async pool => {
    const { rows } = await pool.query(`${candidates} AND ($2::text IS NULL OR r.run_id>$2)
      ORDER BY r.run_id LIMIT 10`, [TERMINAL_STATUSES, cursor]);
    cursor = rows.length === 10 ? rows.at(-1).run_id : null;
    for (const row of rows) {
      try { await settle(pool, row, inspect, emit); }
      catch (error) { console.warn('[managed-coding-exit] settlement failed:', error.message); }
    }
  };
}
