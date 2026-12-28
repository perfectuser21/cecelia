/** Static SQL aliases only. Evidence is the protected reservation, not a task PATCH field. */
export const workspaceInspectLaunchSql=(task,run,launch,{historical=false}={})=>`(
  ${run}.context->'workspace_resume_reserved'='true'::jsonb
  AND ${launch}->>'schema_version'='fleet-coding-inspect/v1'
  AND ${launch}->>'status' IN ('submitted','running','exited')
  AND (SELECT count(*)=1 FROM task_events workspace_unique
    WHERE workspace_unique.task_id=${task}.id AND workspace_unique.event_type='managed_workspace_resume_reserved'
      AND workspace_unique.payload#>>'{manifest,new_run_id}'=${run}.run_id)
  AND (SELECT count(*)=1 FROM task_events workspace_reservation
    WHERE workspace_reservation.task_id=${task}.id AND workspace_reservation.event_type='managed_workspace_resume_reserved'
      AND workspace_reservation.payload#>>'{manifest,schema_version}' IN ('managed-workspace-resume/v1','managed-workspace-resume/v2','managed-workspace-resume/v3')
      AND workspace_reservation.payload#>>'{manifest,task_id}'=${task}.id::text
      AND workspace_reservation.payload#>>'{manifest,new_run_id}'=${run}.run_id
      AND (
        (workspace_reservation.payload#>>'{manifest,claimed_by}'=COALESCE(${run}.result#>>'{managed_coding_exit,claimed_by}',${task}.claimed_by)
         AND (workspace_reservation.payload#>>'{manifest,claim_epoch}')::timestamptz=COALESCE((${run}.result#>>'{managed_coding_exit,claimed_at}')::timestamptz,${task}.claimed_at))
        ${historical ? `OR (${run}.result#>>'{managed_coding_exit,claimed_by}' IS NULL
          AND ${run}.result#>>'{managed_coding_exit,claimed_at}' IS NULL
          AND btrim(COALESCE(workspace_reservation.payload#>>'{manifest,claimed_by}',''))<>''
          AND btrim(COALESCE(workspace_reservation.payload#>>'{manifest,claim_epoch}',''))<>''
          AND (${run}.run_id IS DISTINCT FROM ${task}.payload->>'current_run_id'
            OR (${task}.status IN ('completed','completed_no_pr','failed','archived') AND ${task}.claimed_by IS NULL AND ${task}.claimed_at IS NULL)))` : ''}
      )
      AND workspace_reservation.payload#>>'{manifest,repo}'=${launch}->>'repo'
      AND workspace_reservation.payload#>>'{manifest,branch}'=${launch}->>'branch'
      AND workspace_reservation.payload#>>'{manifest,base_sha}'=${task}.payload->>'base_sha')
)`;
