// 未知、重复或无关联的结果仍计入当前预算；仅排除可验证的同一认领下历史退出。
export function currentRunDeferredSql(event,task,runId) {
 return `NOT EXISTS (SELECT 1 FROM task_events source
  WHERE source.task_id=${event}.task_id AND source.event_type='managed_delivery_recovery_attempt'
    AND source.payload->>'attempt_id'=${event}.payload->>'attempt_id'
    AND source.payload->>'attempt_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND source.payload->>'run_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND source.payload->>'run_id' IS NOT NULL AND source.payload->>'run_id'<>${runId}
    AND source.payload->>'claimer'=${task}.claimed_by
    AND (SELECT count(*) FROM task_events same WHERE same.task_id=${event}.task_id
      AND same.event_type='managed_delivery_recovery_attempt'
      AND same.payload->>'attempt_id'=${event}.payload->>'attempt_id')=1
    AND (SELECT count(*) FROM task_events outcome WHERE outcome.task_id=${event}.task_id
      AND outcome.event_type IN ('managed_delivery_deferred','managed_delivery_rejected','verified_merge_reconciled')
      AND outcome.payload->>'attempt_id'=${event}.payload->>'attempt_id')=1
    AND CASE WHEN pg_input_is_valid(source.payload->>'claim_epoch','timestamp with time zone')
      THEN (source.payload->>'claim_epoch')::timestamptz=${task}.claimed_at ELSE false END
    AND (SELECT count(*) FROM task_runs old WHERE old.task_id=${event}.task_id AND old.run_id=source.payload->>'run_id')=1
    AND (SELECT count(*) FROM task_runs current_run WHERE current_run.task_id=${event}.task_id AND current_run.run_id=${runId})=1
    AND EXISTS (SELECT 1 FROM task_runs old JOIN task_runs current_run ON current_run.task_id=old.task_id AND current_run.run_id=${runId}
      WHERE old.task_id=${event}.task_id AND old.run_id=source.payload->>'run_id' AND old.ended_at IS NOT NULL
      AND old.status='failed' AND old.started_at<current_run.started_at AND old.ended_at<=current_run.started_at
      AND old.result->'managed_coding_exit' @> jsonb_build_object('schema_version','fleet-coding-inspect/v1','status','exited',
        'retry_safe',false,'task_id',${task}.id,'run_id',old.run_id,'claimed_by',${task}.claimed_by)
      AND old.result->'exit_code'=old.result#>'{managed_coding_exit,exit_code}'
      AND CASE WHEN pg_input_is_valid(old.result#>>'{managed_coding_exit,claimed_at}','timestamp with time zone')
        THEN (old.result#>>'{managed_coding_exit,claimed_at}')::timestamptz=${task}.claimed_at ELSE false END
      AND old.context#>>'{coding_launch,task_id}'=${task}.id::text
      AND old.context#>>'{coding_launch,run_id}'=old.run_id
      AND old.context#>>'{coding_launch,repo}'=old.result#>>'{managed_coding_exit,repo}'
      AND old.context#>>'{coding_launch,branch}'=old.result#>>'{managed_coding_exit,branch}'
      AND old.context#>>'{coding_launch,machine_id}'=old.result#>>'{managed_coding_exit,machine_id}'
      AND old.context#>>'{coding_launch,account_id}'=old.result#>>'{managed_coding_exit,account_id}'
      AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=old.task_id AND x.event_type='managed_coding_exit_reconciled'
        AND x.payload=old.result->'managed_coding_exit'))) `;
}

// 新运行必须通过现有受保护预约核验，才能独立计算预算。
export async function hasAuthorizedRunBudget(db,taskId,runId) {
 try {
  const {readManagedWorkspaceResumeReservation}=await import('./managed-workspace-resume-read.js');
  const manifest=await readManagedWorkspaceResumeReservation(db,taskId,runId);
  return ['managed-workspace-resume/v2','managed-workspace-resume/v3'].includes(manifest?.schema_version);
 } catch {return false;}
}

// 仅首轮观察归档与独立接续预约共同指向的同一拒绝可以按历史处理。
export function relevantRejectionSql(e,t) {
 return `(${e}.event_type='managed_delivery_rejected' AND NOT COALESCE((
  ${e}.payload->>'code'='VERIFIED_MERGE_EVIDENCE_INVALID'
  AND NOT (${currentRunDeferredSql(e,t,`${t}.payload->>'current_run_id'`)})
  AND 1=(SELECT count(*) FROM task_events archive
    JOIN task_events activation ON activation.task_id=archive.task_id AND activation.event_type='managed_workspace_resume_reserved'
    JOIN task_events attempted ON attempted.task_id=archive.task_id AND attempted.event_type='managed_delivery_recovery_attempt'
    WHERE archive.task_id=${e}.task_id AND archive.event_type='managed_initial_pr_archived'
     AND archive.payload->>'schema_version'='managed-initial-pr-archive/v1'
     AND archive.payload->>'rejection'=${e}.payload->>'attempt_id'
     AND archive.payload->>'claimed_by'=${t}.claimed_by
     AND archive.payload->>'route_id'=${t}.payload->>'routing_receipt_id'
     AND attempted.payload->>'attempt_id'=archive.payload->>'rejection'
     AND attempted.payload->>'run_id'=archive.payload->>'run_id'
     AND attempted.payload->>'head_sha'=archive.payload->>'head_sha'
     AND activation.payload->>'initial_candidate_sha256'=archive.payload->>'candidate_sha256'
     AND activation.payload#>>'{manifest,schema_version}'='managed-workspace-resume/v2'
     AND activation.payload#>>'{manifest,old_run_id}'=archive.payload->>'run_id'
     AND activation.payload#>>'{manifest,old_checkout_head}'=archive.payload->>'head_sha'
     AND activation.payload#>>'{manifest,pr,url}'=archive.payload->>'pr_url')
 ),false))`;
}
