import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
const projectCandidateSql = `tasks.result#>'{coding_pathway_selection,actor}'=to_jsonb(tasks.claimed_by)
  AND candidate @> jsonb_build_object('schema_version',1,'stage','candidate','task_id',tasks.id,
    'current_run_id',r.run_id,'actor',tasks.claimed_by,'repo',launch->>'repo','pr_state','OPEN','merged',false)
  AND (NOT (candidate ? 'run_id') OR candidate->'run_id'=to_jsonb(r.run_id))
  AND (NOT (candidate ? 'base_sha') OR candidate->'base_sha'=tasks.payload->'base_sha')
  AND (NOT (candidate ? 'branch') OR candidate->'branch'=launch->'branch')
  AND candidate->>'repo' ~ '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$'
  AND jsonb_typeof(tasks.payload->'repo')='string'
  AND tasks.payload->>'repo' IN (candidate->>'repo',split_part(candidate->>'repo','/',2))
  AND jsonb_typeof(candidate->'pr_number')='number' AND candidate->>'pr_number' ~ '^[1-9][0-9]*$'
  AND candidate->>'pr_url'='https://github.com/' || (candidate->>'repo') || '/pull/' || (candidate->>'pr_number')
  AND jsonb_typeof(candidate->'head_sha')='string' AND jsonb_typeof(tasks.payload->'base_sha')='string'
  AND candidate->>'head_sha' ~ '^[a-f0-9]{40}$' AND tasks.payload->>'base_sha' ~ '^[a-f0-9]{40}$'
  AND candidate->>'head_sha'<>tasks.payload->>'base_sha'`;

const projectIdleSql = `NOT EXISTS (SELECT FROM callback_queue WHERE (task_id=tasks.id OR run_id=r.run_id) AND processed_at IS NULL)
  AND NOT EXISTS (SELECT FROM task_leases WHERE task_id=tasks.id AND released_at IS NULL)
  AND NOT EXISTS (SELECT FROM capacity_reservations WHERE task_id=tasks.id AND status IS DISTINCT FROM 'released')
  AND NOT EXISTS (SELECT FROM kernel_controller_sessions WHERE task_id=tasks.id AND status='active')
  AND NOT EXISTS (SELECT FROM headed_task_takeovers WHERE task_id=tasks.id)
  AND NOT EXISTS (SELECT FROM initiative_runs WHERE current_task_id=tasks.id AND (phase IN ('done','failed')) IS NOT TRUE)`;

const observedAt = `'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'`;

const sameLaunch = `jsonb_build_object('task_id', tasks.id, 'run_id', other.run_id,
  'repo', launch->>'repo', 'branch', launch->>'branch',
  'machine_id', launch->>'machine_id', 'account_id', launch->>'account_id')`;

// Notion 投影回写会刷新运行行的 xmin，结算事务写下的两个 NOW() 和事件时间保持不变。
const settled = `other.started_at < r.started_at AND other.ended_at > r.started_at
  AND other.ended_at <= statement_timestamp() AND btrim(other.run_id)<>''
  AND prior @> ${sameLaunch} AND ((prior->>'schema_version'='fleet-coding-start/v1'
    AND prior->>'status' IN ('accepted','already_accepted')) OR ${workspaceInspectLaunchSql('tasks','other','prior',{historical:true})})
  AND jsonb_typeof(old_exit->'exit_code')='number' AND old_exit->>'exit_code' ~ '^(0|-?[1-9][0-9]*)$'
  AND other.result->'exit_code'=old_exit->'exit_code'
  AND other.status=CASE WHEN old_exit->'exit_code'='0'::jsonb THEN 'success' ELSE 'failed' END
  AND old_exit->>'observed_at' ~ ${observedAt}
  AND old_exit=${sameLaunch} || jsonb_build_object('schema_version','fleet-coding-inspect/v1','status','exited',
    'signal',null,'retry_safe',false,'exit_code',other.result->'exit_code','observed_at',old_exit->>'observed_at')
  AND (SELECT count(*)=1 FROM task_events e WHERE e.task_id=tasks.id
    AND e.event_type='managed_coding_exit_settled' AND e.payload->>'run_id'=other.run_id)
  AND EXISTS (SELECT FROM task_runs saved JOIN task_events e ON e.task_id=saved.task_id
    WHERE saved.id=other.id AND saved.xmin=other.xmin AND e.event_type='managed_coding_exit_settled'
      AND e.payload=old_exit AND e.created_at=other.ended_at AND other.updated_at=e.created_at
      AND (e.xmin=other.xmin OR (age(e.xmin)>age(other.xmin)
        AND other.notion_synced_at BETWEEN other.ended_at AND statement_timestamp()
        AND btrim(other.notion_id)<>'' AND btrim(other.notion_digest)<>''))
    FOR SHARE OF saved,e SKIP LOCKED)
  AND NOT EXISTS (SELECT FROM callback_queue WHERE run_id=other.run_id AND processed_at IS NULL)`;

export const codingHistorySql = `CROSS JOIN LATERAL (
  SELECT jsonb_object_agg(other.run_id,other.xmin::text) AS versions,
    bool_and((${settled}) IS TRUE) AS settled
  FROM task_runs other
  CROSS JOIN LATERAL (SELECT other.context->'coding_launch' AS prior,other.result->'managed_coding_exit' AS old_exit) past
  WHERE tasks.task_type='codex_dev' AND other.task_id=tasks.id AND other.id<>r.id
    AND (other.ended_at <= r.started_at AND other.status IN ('success','failed','timeout','cancelled')) IS NOT TRUE
) history`;

const merged = `tasks.result->'ship_terminal' @> jsonb_build_object('schema_version',1,'pr_state','MERGED',
    'task_id',tasks.id,'actor',tasks.claimed_by,'repo',candidate->'repo','pr_number',candidate->'pr_number',
    'pr_url',candidate->'pr_url','head_sha',candidate->'head_sha')
  AND jsonb_typeof(tasks.result#>'{ship_terminal,merge_sha}')='string'
  AND tasks.result#>>'{ship_terminal,merge_sha}' ~ '^[0-9a-f]{40}$'`;

const confirmed = `history.settled
  AND r.status='running' AND r.ended_at IS NULL
  AND tasks.payload->>'headed_manual' IS DISTINCT FROM 'true'
  AND tasks.payload->>'parallel_worker' IS DISTINCT FROM 'true'
  AND receipt @> '{"schema_version":"fleet-coding-inspect/v1","status":"exited","retry_safe":false}'
  AND receipt->>'observed_at' ~ ${observedAt}
  AND (receipt->'signal'='null'::jsonb OR receipt->>'signal' ~ '^SIG[A-Z0-9]{1,12}$')
  AND (NOT (r.result ? 'exit_code') OR r.result->'exit_code'=receipt->'exit_code')
  AND candidate->'branch'=launch->'branch' AND ${merged}`;

const projectProof = `${projectCandidateSql} AND ${projectIdleSql}`;
const projectFailedWithoutCandidate = `tasks.status='blocked'
  AND to_jsonb(tasks)->>'blocked_reason'='managed_coding_worker_exited'
  AND candidate IS NULL AND to_jsonb(tasks)->>'pr_url' IS NULL
  AND (tasks.result#>>'{coding_pathway_selection,actor}'=tasks.claimed_by OR (
    (tasks.result IS NULL OR tasks.result='{}'::jsonb)
    AND to_jsonb(tasks)->>'pr_status' IS NULL AND to_jsonb(tasks)->>'pr_merged_at' IS NULL
    AND tasks.payload->>'pr_url' IS NULL
    AND NOT (tasks.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
    AND NOT EXISTS (SELECT FROM task_events e WHERE e.task_id=tasks.id AND e.event_type IN
      ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
    AND NOT EXISTS (SELECT FROM projection_commands c WHERE c.entity_id=tasks.id AND c.entity_type='tasks'
      AND c.command_type='cancel_requested')
    AND NOT EXISTS (SELECT FROM task_leases l WHERE l.task_id=tasks.id)
    AND NOT EXISTS (SELECT FROM task_runs other WHERE other.task_id=tasks.id AND other.id<>r.id)
  ))
  AND r.status='failed' AND r.error_message='managed_coding_worker_exited'
  AND r.ended_at BETWEEN r.started_at AND statement_timestamp()
  AND r.result->'exit_code'=receipt->'exit_code'
  AND receipt @> '{"schema_version":"fleet-coding-inspect/v1","status":"exited","retry_safe":false}'
  AND receipt->>'observed_at' ~ ${observedAt}
  AND (receipt->'signal'='null'::jsonb OR receipt->>'signal' ~ '^SIG[A-Z0-9]{1,12}$')
  AND EXISTS (SELECT FROM task_events e WHERE e.task_id=tasks.id
    AND e.event_type='managed_coding_exit_reconciled' AND e.payload=receipt)
  AND (history.versions IS NULL OR history.settled) AND ${projectIdleSql}`;
const projectFailedOpenCandidate = `tasks.status='blocked'
  AND to_jsonb(tasks)->>'blocked_reason'='managed_coding_worker_exited'
  AND r.status='failed' AND r.error_message='managed_coding_worker_exited'
  AND r.ended_at BETWEEN r.started_at AND statement_timestamp()
  AND r.result->'exit_code'=receipt->'exit_code'
  AND receipt @> '{"schema_version":"fleet-coding-inspect/v1","status":"exited","retry_safe":false}'
  AND receipt->>'observed_at' ~ ${observedAt}
  AND (receipt->'signal'='null'::jsonb OR receipt->>'signal' ~ '^SIG[A-Z0-9]{1,12}$')
  AND EXISTS (SELECT FROM task_events e WHERE e.task_id=tasks.id
    AND e.event_type='managed_coding_exit_reconciled' AND e.payload=receipt)
  AND (history.versions IS NULL OR history.settled)
  AND ${projectProof}
  AND NOT (tasks.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
  AND NOT EXISTS (SELECT FROM task_events e WHERE e.task_id=tasks.id AND e.event_type IN
    ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped','managed_pr_merge_reserved'))
  AND NOT EXISTS (SELECT FROM projection_commands c WHERE c.entity_id=tasks.id AND c.entity_type='tasks'
    AND c.command_type='cancel_requested')
  AND NOT EXISTS (SELECT FROM task_leases l WHERE l.task_id=tasks.id)
  AND NOT EXISTS (SELECT FROM task_events u WHERE u.event_type='managed_pr_update_reserved'
    AND u.payload->>'repo'=candidate->>'repo' AND u.payload->>'pr_number'=candidate->>'pr_number'
    AND NOT EXISTS (SELECT FROM task_events outcome WHERE outcome.task_id=u.task_id
      AND outcome.event_type IN ('managed_pr_update_verified','managed_pr_update_rejected')
      AND outcome.payload->>'action_id'=u.payload->>'action_id'))
  AND (SELECT count(*) FROM task_events e WHERE e.task_id=tasks.id AND e.event_type='managed_open_pr_exit_blocked' AND e.payload->>'run_id'=r.run_id)=1
  AND EXISTS (SELECT FROM task_events e JOIN task_events c ON c.task_id=e.task_id
    AND c.event_type='managed_pr_candidate_recorded' AND c.payload->>'run_id'=r.run_id
    AND c.payload->>'candidate_sha256'=e.payload->>'candidate_sha256'
    WHERE (SELECT count(*) FROM task_events d WHERE d.task_id=tasks.id AND d.event_type='managed_pr_candidate_recorded'
      AND d.payload->>'run_id'=r.run_id AND d.payload->>'candidate_sha256'=e.payload->>'candidate_sha256')=1
    AND e.task_id=tasks.id AND e.event_type='managed_open_pr_exit_blocked'
    AND e.payload @> jsonb_build_object('schema_version','managed-open-pr-exit-blocked/v1',
      'task_id',tasks.id,'run_id',r.run_id,'claimed_by',tasks.claimed_by,'repo',candidate->'repo',
      'branch',launch->'branch','pr_number',candidate->'pr_number','pr_url',candidate->'pr_url',
      'head_sha',candidate->'head_sha','exit_code',receipt->'exit_code')
    AND (e.payload->>'claim_epoch')::timestamptz=tasks.claimed_at
    AND (c.payload->>'claim_epoch')::timestamptz=tasks.claimed_at)`;
export const projectExitSql = `((tasks.status='in_progress' AND r.status='running' AND r.ended_at IS NULL
  AND ${projectProof} AND (history.versions IS NULL OR (${confirmed})))
  OR (${projectFailedWithoutCandidate}) OR (${projectFailedOpenCandidate}))`;
export const poolHistorySql = `(history.versions IS NULL OR (${confirmed} AND ${projectProof}))`;

export function noRuntimeWriter(before, after, id, run, versions) {
  if (before.ids.has(id) || after.ids.has(id)) return false;
  if (run === undefined) return true;
  return [run, ...Object.keys(versions ?? {})].every(key => !before.runs.has(key) && !after.runs.has(key));
}
