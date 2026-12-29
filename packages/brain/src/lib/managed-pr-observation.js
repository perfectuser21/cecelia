import { isDeepStrictEqual } from 'node:util';
import { attachManagedDelivery } from './managed-delivery-status.js';
import { hasWorkspaceResumeAuthority } from './managed-workspace-resume-authority.js';
import { observeSerialPull, readManagedPrResumeGithub } from './managed-pr-resume-github.js';

function reject() { throw Error('managed_pr_observation_unconfirmed'); }

async function currentRun(pool, id, run) {
  const { rows } = await pool.query(`SELECT t.id,t.project_id,t.status,t.task_type,t.executor_kind,
      t.claimed_by,t.claimed_at::text AS claimed_at,t.payload,t.result
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND r.run_id=$2 AND t.status='in_progress' AND t.task_type='codex_dev'
      AND t.executor_kind='external-worker' AND t.blocked_reason IS NULL AND t.pr_url IS NULL
      AND t.result->'ship_candidate' IS NULL AND t.result->'ship_terminal' IS NULL
      AND t.result#>>'{coding_pathway_selection,actor}'=t.claimed_by
      AND r.status='running' AND r.ended_at IS NULL AND NOT (r.context ? 'workspace_resume_reserved')
      AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id=t.id
        AND e.event_type='managed_workspace_resume_reserved' AND e.payload#>>'{manifest,new_run_id}'=$2)`, [id,run]);
  const task = rows[0], p = task?.payload;
  if (rows.length !== 1 || !task.project_id || p.director_request !== true
    || p.base_repo !== 'perfectuser21/cecelia' || p.repo !== 'cecelia'
    || !['serial','frozen'].includes(p.director_coding_scope?.status)
    || !await hasWorkspaceResumeAuthority(pool, task, [])) reject();
  await attachManagedDelivery(pool, [task], {inspect:true});
  const authority = task.managed_delivery?.execution_authority;
  if (authority?.state !== 'observed_running' || authority.run_id !== run
    || authority.claimer !== task.claimed_by || authority.claim_epoch !== task.claimed_at) reject();
  return { repo:p.base_repo, branch:p.branch, base:p.base_sha, scope:p.director_coding_scope,
    actor:task.claimed_by, epoch:task.claimed_at, project:task.project_id, route:p.routing_receipt_id };
}

export async function observeManagedPr(pool, id, run, options) {
  const current = await currentRun(pool, id, run);
  const read = current.scope.status === 'serial' ? observeSerialPull : readManagedPrResumeGithub;
  const pr = await read(current, options);
  if (!isDeepStrictEqual(current, await currentRun(pool,id,run))) reject();
  return { task_id:id, run_id:run, actor:current.actor, repo:current.repo, branch:current.branch,
    pr_number:pr.number, pr_url:pr.url, head_sha:pr.head, base_sha:current.base, pr_state:'OPEN' };
}
