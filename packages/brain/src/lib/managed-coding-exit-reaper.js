import { reconcileManagedCodingExit } from './managed-coding-exit-reconcile.js';
import { createPastRunReaper } from './managed-coding-past-runs.js';
import { relevantRejectionSql, currentRunDeferredSql, hasAuthorizedRunBudget } from './managed-delivery-run-budget.js';

const initial = `(tasks.payload#>>'{director_coding_scope,resolver}'='director-cecelia-f1-v1'
 AND tasks.payload#>>'{director_coding_scope,status}'='frozen'
 AND tasks.result#>>'{ship_candidate,evidence,0,result}'='OBSERVED'
 AND (NOT EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=tasks.id AND x.event_type='managed_workspace_resume_reserved')
   OR (tasks.result#>'{ship_candidate,dod_evidence}'='{}'::jsonb
     AND (tasks.result#>>'{ship_candidate,evidence,0,command}' LIKE 'gh pr view % --repo perfectuser21/cecelia --json number,url,state,headRefName,headRefOid,isCrossRepository,baseRefOid'
       OR (tasks.result#>>'{ship_candidate,evidence,0,command}'='gh pr view --json number,url,state,headRefOid'
         AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=tasks.id AND x.event_type='managed_pr_candidate_refreshed'
           AND x.payload->>'run_id'=tasks.payload->>'current_run_id')))
     AND EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=tasks.id AND x.event_type='managed_pr_candidate_recorded'
       AND x.payload->>'run_id'=tasks.payload->>'current_run_id'))))`;
const globalBudget = `(SELECT COUNT(*) FROM task_events e WHERE e.task_id=tasks.id
  AND e.event_type='managed_delivery_deferred') < 10
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=tasks.id
    AND e.event_type IN ('managed_delivery_rejected','managed_delivery_deferred')
    AND e.created_at > NOW() - interval '2 minutes')`;
const scoped = currentRunDeferredSql('e','tasks',"tasks.payload->>'current_run_id'");

export function createManagedCodingExitReaper({ reconcile = reconcileManagedCodingExit, recover, openRecovery, inspect, emit } = {}) {
  const reapPast = createPastRunReaper({ inspect, emit });
  let cursor = null;
  return async pool => {
    await reapPast(pool);
    const { rows } = await pool.query(`
      SELECT id, EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=tasks.id
          AND e.event_type='managed_delivery_rejected') AS has_rejection, ${initial} AS first_observation, claimed_at::text AS claimed_at, payload->>'current_run_id' AS current_run_id,
        (${globalBudget}) AS global_budget_available,
        EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id=tasks.id
          AND r.run_id=tasks.payload->>'current_run_id'
          AND r.result->'managed_coding_exit' IS NOT NULL) AS delivery_pending
      FROM tasks
      WHERE task_type='codex_dev' AND status='in_progress' AND executor_kind='external-worker'
        AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM task_runs r
          WHERE r.task_id=tasks.id AND r.run_id=tasks.payload->>'current_run_id'
            AND r.status='running' AND r.ended_at IS NULL
            AND r.context ? 'coding_launch'
            AND NOT EXISTS (
              SELECT 1 FROM task_runs older
              WHERE tasks.payload->>'director_request'='true' AND tasks.result->'ship_candidate' IS NOT NULL
                AND older.task_id=r.task_id AND older.run_id<>r.run_id AND older.started_at<r.started_at
                AND older.status='running' AND older.ended_at IS NULL AND older.context ? 'coding_launch'
            )
            AND (r.result->'managed_coding_exit' IS NULL OR (
              tasks.payload->>'director_request'='true'
              AND tasks.result->'ship_candidate' IS NOT NULL
              AND (tasks.result->'ship_terminal' IS NULL OR tasks.result->'handoff' IS NULL)
            ))
        )
        AND claimed_at < NOW() - interval '2 minutes'
        AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=tasks.id
          AND ${relevantRejectionSql('e','tasks')} AND NOT COALESCE((${initial} AND e.payload->>'code'='VERIFIED_MERGE_EVIDENCE_INVALID'),false))
        AND ((${globalBudget}) OR (
          tasks.result->'ship_candidate' IS NOT NULL
          AND (SELECT count(*) FROM task_events a WHERE a.task_id=tasks.id AND a.event_type='managed_workspace_resume_reserved'
            AND a.payload#>>'{manifest,new_run_id}'=tasks.payload->>'current_run_id'
            AND a.payload#>>'{manifest,claimed_by}'=tasks.claimed_by
            AND a.payload#>>'{manifest,schema_version}' IN ('managed-workspace-resume/v2','managed-workspace-resume/v3'))=1
          AND (SELECT count(*) FROM task_events e WHERE e.task_id=tasks.id
            AND e.event_type='managed_delivery_deferred' AND (${scoped})) < 10
          AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=tasks.id
            AND e.event_type='managed_delivery_deferred' AND (${scoped}) AND e.created_at>NOW()-interval '2 minutes')
        ))
        AND ($1::timestamptz IS NULL OR (claimed_at,id) > ($1::timestamptz,$2::uuid))
      ORDER BY claimed_at ASC,id ASC LIMIT 10`, [cursor?.claimed_at ?? null, cursor?.id ?? null]);
    cursor = rows.length === 10 ? rows.at(-1) : null;
    for (const row of rows) {
      try {
        if((!row.global_budget_available||(row.has_rejection&&!row.first_observation))&&!await hasAuthorizedRunBudget(pool,row.id,row.current_run_id))continue;
        if (row.delivery_pending) {
          if(row.first_observation){
            const recoverFirst=openRecovery??(await import('./managed-coding-open-pr-recovery.js')).recoverOpenPrCandidateExit;
            await recoverFirst({pool,taskId:row.id});
            continue;
          }
          const resume = recover ?? (await import('./verified-merge-reconciliation.js')).reconcileVerifiedMerge;
          try { await resume({ pool, taskId: row.id, managedDelivery: true }); }
          catch(error) {
            if(error?.code!=='VERIFIED_MERGE_GITHUB_PENDING')throw error;
            const recoverOpen=openRecovery??(await import('./managed-coding-open-pr-recovery.js')).recoverOpenPrCandidateExit;
            await recoverOpen({pool,taskId:row.id});
          }
        } else await reconcile({ pool, taskId: row.id });
      }
      catch (error) { console.warn('[managed-coding-exit] reconcile failed:', error.message); }
    }
  };
}
