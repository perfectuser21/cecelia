import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
export const identityFields = ['task_id', 'run_id', 'repo', 'branch', 'machine_id', 'account_id'];

export function binding(task, { allowCandidate = false } = {}) {
  if (task?.task_type !== 'codex_dev' || task.status !== 'in_progress'
    || task.executor_kind !== 'external-worker' || !task.claimed_by || !task.claimed_at
    || (!allowCandidate && task.result?.ship_candidate)) return null;
  return launchIdentity(task, task.payload?.current_run_id, task.coding_launch, {allowWorkspaceInspect:task.workspace_resume_inspect===true});
}

export function launchIdentity(task, runId, launch, {allowWorkspaceInspect=false}={}) {
  const started=launch?.schema_version === 'fleet-coding-start/v1' && ['accepted','already_accepted'].includes(launch.status);
  const inspected=allowWorkspaceInspect && launch?.schema_version === 'fleet-coding-inspect/v1' && ['submitted','running','exited'].includes(launch.status);
  if ((!started && !inspected)
    || !identityFields.every(key => typeof launch[key] === 'string' && launch[key].trim())
    || launch.task_id !== task.id || launch.run_id !== runId
    || launch.branch !== task.payload?.branch
    || ![launch.repo, `https://github.com/${launch.repo}`].includes(task.payload?.base_repo)
    || launch.machine_id !== 'us-mac-m4' || !/^team[1-6]$/.test(launch.account_id ?? '')) return null;
  return Object.fromEntries(identityFields.map(key => [key, launch[key]]));
}

export async function load(pool, taskId, lock = false) {
  const { rows } = await pool.query(`
    SELECT t.id,t.project_id,t.task_type,t.status,t.executor_kind,t.claimed_by,t.claimed_at::text AS claimed_at,
      t.payload,t.result,r.result->'artifacts' AS artifacts,r.context->'coding_launch' AS coding_launch,
      ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')")} AS workspace_resume_inspect
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND r.status='running' AND r.ended_at IS NULL
      AND r.result->'managed_coding_exit' IS NULL${lock ? ' FOR UPDATE OF t, r' : ''}`, [taskId]);
  return rows.length === 1 ? rows[0] : null;
}
