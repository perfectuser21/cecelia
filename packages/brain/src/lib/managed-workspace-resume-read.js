import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
import { validOperatorInventory, validWorkspaceResumeFile } from './managed-workspace-resume-evidence.js';
import { hasWorkspaceResumeAuthority } from './managed-workspace-resume-authority.js';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const fail = () => { throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'), { code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED' }); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keys = ['schema_version','task_id','old_run_id','old_machine_id','old_account_id','new_run_id','claimed_by','claim_epoch','repo','branch','base_sha','scope','files','review_evidence'];
/** Read only: reservation event is a privileged server write, never a task PATCH field. */
export async function readManagedWorkspaceResume(pool, taskId, runId, { checkAuthority } = {}) {
  if (!UUID.test(taskId ?? '') || !UUID.test(runId ?? '')) fail();
  const events = await pool.query(`SELECT payload FROM task_events WHERE task_id=$1
    AND event_type='managed_workspace_resume_reserved' AND payload#>>'{manifest,new_run_id}'=$2`, [taskId, runId]);
  if (!events.rowCount) {
    const reserved=await pool.query(`SELECT 1 FROM task_runs WHERE task_id=$1 AND run_id=$2
      AND context ? 'workspace_resume_reserved'`,[taskId,runId]);
    if (reserved.rowCount) fail();
    const ordinary=await pool.query(`SELECT 1 FROM tasks WHERE id=$1 AND status='in_progress'
      AND payload->>'current_run_id'=$2`,[taskId,runId]);
    if (ordinary.rowCount!==1) fail();
    return null;
  }
  if (events.rowCount !== 1) fail();
  const event=events.rows[0].payload, m=event?.manifest;
  const review=m?.review_evidence;
  if (!m || Object.keys(m).sort().join(',') !== [...keys].sort().join(',')
    || m.schema_version !== 'managed-workspace-resume/v1' || m.task_id !== taskId || m.new_run_id !== runId
    || !UUID.test(m.old_run_id ?? '') || m.old_run_id === runId || !UUID.test(event.route_id ?? '')
    || m.old_machine_id!=='us-mac-m4' || !/^team[1-6]$/.test(m.old_account_id??'')
    || !HASH.test(event.selection_sha256 ?? '') || typeof m.claimed_by !== 'string' || !m.claimed_by.trim()
    || typeof m.claim_epoch !== 'string' || !Number.isFinite(Date.parse(m.claim_epoch))
    || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(m.repo ?? '') || !isCanonicalTaskBranch(m.branch)
    || !SHA.test(m.base_sha ?? '') || !m.scope || typeof m.scope !== 'object' || Array.isArray(m.scope)
    || !Array.isArray(m.files) || m.files.length > 1000 || !m.files.every(validWorkspaceResumeFile)
    || new Set(m.files.map(f=>f.path)).size !== m.files.length
    || !review || Object.keys(review).sort().join(',')!==[...['base_sha','evidence_sha256','history_run_count','latest_exit_code','schema_version','workspace_clean'],
      ...(review.operator_verified_inventory===undefined?[]:['operator_verified_inventory'])].sort().join(',')
    || review.schema_version!=='managed-workspace-review-evidence/v1' || review.base_sha!==m.base_sha
    || !Number.isSafeInteger(review.history_run_count) || review.history_run_count<1
    || !Number.isInteger(review.latest_exit_code) || review.latest_exit_code===0
    || review.workspace_clean!==(m.files.length===0) || !HASH.test(review.evidence_sha256??'')
    || review.evidence_sha256!==event.evidence_sha256
    || (review.operator_verified_inventory!==undefined&&!validOperatorInventory(review.operator_verified_inventory))
    || !isDeepStrictEqual(review.operator_verified_inventory,event.operator_verified_inventory)) fail();
  const { rows } = await pool.query(`SELECT t.*,t.claimed_at::text AS claim_epoch,
      r.evidence AS route_evidence,
      (SELECT count(*)::int FROM task_runs h WHERE h.task_id=t.id AND h.run_id<>$2) AS history_count,
      (SELECT h.result#>>'{managed_coding_exit,exit_code}' FROM task_runs h WHERE h.task_id=t.id AND h.run_id=$4) AS old_exit
      FROM tasks t
    JOIN work_routing_receipts r ON r.id=$3 AND r.task_id=t.id
    JOIN task_runs run ON run.task_id=t.id AND run.run_id=$2 AND run.status='running' AND run.ended_at IS NULL
      AND run.context->'workspace_resume_reserved'='true'::jsonb
    WHERE t.id=$1 AND t.status='in_progress' AND t.task_type='codex_dev' AND t.executor_kind='external-worker'
      AND t.payload->>'current_run_id'=$2 AND t.payload->>'routing_receipt_id'=$3::text AND t.claimed_at=$5::timestamptz
      AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
      AND EXISTS(SELECT 1 FROM task_runs previous WHERE previous.task_id=t.id AND previous.run_id=$4
        AND previous.status='failed' AND previous.ended_at IS NOT NULL
        AND previous.context#>>'{coding_launch,machine_id}'=$6 AND previous.context#>>'{coding_launch,account_id}'=$7)
      AND NOT EXISTS(SELECT 1 FROM task_runs other WHERE other.task_id=t.id AND other.run_id<>$2
        AND (other.ended_at IS NULL OR other.status NOT IN ('success','failed','timeout','cancelled')))
      AND NOT EXISTS(SELECT 1 FROM projection_commands c WHERE c.entity_id=t.id AND c.entity_type='tasks' AND c.command_type='cancel_requested')
      AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type IN
        ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
      AND NOT EXISTS(SELECT 1 FROM work_routing_receipts n WHERE n.supersedes_receipt_id=r.id)`, [taskId,runId,event.route_id,m.old_run_id,m.claim_epoch,m.old_machine_id,m.old_account_id]);
  if (rows.length !== 1) fail();
  const t=rows[0], p=t.payload, route=t.route_evidence;
  if (t.history_count!==review.history_run_count || t.old_exit!==String(review.latest_exit_code)
    || t.claimed_by !== m.claimed_by
    || p.base_repo !== m.repo || p.branch !== m.branch || p.base_sha !== m.base_sha
    || !isDeepStrictEqual(p.director_coding_scope,m.scope) || !isDeepStrictEqual(route?.director_coding_scope,m.scope)
    || route?.branch !== m.branch || route?.base_sha !== m.base_sha
    || !t.result?.coding_pathway_selection || hash(t.result.coding_pathway_selection) !== event.selection_sha256
    || (m.files.length>0 && !f1WriteSetContains({ ...m.scope, path_prefixes:m.scope.path_prefixes ?? [] },m.files.map(f=>f.path)))
    || !await hasWorkspaceResumeAuthority(pool,t,m.files,checkAuthority?{scopedAuthority:checkAuthority}:{})) fail();
  return Object.fromEntries(keys.map(key=>[key,m[key]]));
}
