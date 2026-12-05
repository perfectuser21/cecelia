import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readToonflowPreparation } from './toonflow-preparation.js';
import { inspectManagedToonflowShipping } from '../execution-directory/coding-worker.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CUTOFF = 'CECELIA_TOONFLOW_SHIPPING_PROOF_FROM';
const PILOT = 'CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID';
const INTENT_SOURCE = /^coding-intent:[a-f0-9]{64}$/u;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function cutoffTimestamp(value) {
  if (typeof value !== 'string' || !UTC.test(value)) return null;
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return null;
  const normalized = time.toISOString();
  return normalized === (value.length === 20 ? value.replace('Z', '.000Z') : value) ? normalized : null;
}

function requestedIdentity(task, expected) {
  const { candidate, branch, runId } = expected ?? {};
  const { repo, pr, base, head, url } = candidate ?? {};
  const registered = task?.result?.ship_candidate;
  if (task?.status !== 'in_progress' || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || !UUID.test(task.id ?? '') || !UUID.test(runId ?? '') || !matchesToonflowCodingPayload(task.payload)
    || task.payload.current_run_id !== runId || task.payload.branch !== branch || task.payload.base_sha !== base
    || typeof task.claimed_by !== 'string' || !task.claimed_by.trim() || registered?.actor !== task.claimed_by
    || repo !== TOONFLOW.repo || !Number.isSafeInteger(pr) || pr <= 0 || !SHA.test(head ?? '') || base === head
    || url !== `https://github.com/${repo}/pull/${pr}`
    || registered?.task_id !== task.id || registered.repo !== repo || registered.pr_number !== pr
    || registered.pr_url !== url || registered.head_sha !== head) return null;
  return { task_id: task.id, run_id: runId, repo, branch, pr, base, head };
}

/**
 * Additional shipping policy only. Callers still enforce native CI, independent Ed25519 QA,
 * and candidate/PR locking before publishing success or merging.
 * Keep the cutoff fixed in protected deployment configuration after activation.
 */
export async function evaluateToonflowShippingPolicy({ db, task, expected, env = process.env,
  inspectShipping = inspectManagedToonflowShipping }) {
  const identity = requestedIdentity(task, expected);
  if (!identity) return { mode: 'held', code: 'TOONFLOW_SHIPPING_IDENTITY_UNCONFIRMED' };
  const pilotEnabled = Object.hasOwn(env, PILOT);
  const cutoffEnabled = Object.hasOwn(env, CUTOFF);
  if (!pilotEnabled && !cutoffEnabled) return { mode: 'legacy' };
  const cutoff = cutoffEnabled ? cutoffTimestamp(env[CUTOFF]) : null;
  const pilot = pilotEnabled ? env[PILOT] : null;
  if ((pilotEnabled && (typeof pilot !== 'string' || !INTENT_SOURCE.test(pilot))) || (cutoffEnabled && !cutoff)) {
    return { mode: 'held', code: 'TOONFLOW_SHIPPING_POLICY_INVALID' };
  }

  try {
    // Cohort is fixed by task creation or the original pilot receipt, never by retry time.
    const { rows: [policy] } = await db.query(`
      SELECT CASE WHEN t.created_at >= $3::timestamptz OR EXISTS (
        SELECT 1 FROM work_routing_receipts route WHERE route.task_id = t.id
          AND route.source = 'conversation' AND route.source_id = $4
          AND route.work_kind = 'coding_mutation' AND route.canonical_task_type = 'codex_dev'
      ) THEN 'explicit' ELSE 'legacy' END AS mode,
      EXISTS (
        SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.run_id = $2
          AND r.run_id = t.payload->>'current_run_id' AND r.status = 'running'
          AND r.ended_at IS NULL AND t.created_at <= r.started_at
          AND r.context->>'source' = 'executor' AND r.context->>'task_type' = 'codex_dev'
          AND r.context->>'executor' = 'codex-bridge'
      ) AS active_run
      FROM tasks t WHERE t.id = $1 AND t.status = 'in_progress' AND t.executor_kind = 'external-worker'
      `, [identity.task_id, identity.run_id, cutoff, pilot]);
    if (policy?.mode === 'legacy') return { mode: 'legacy' };
    if (policy?.mode !== 'explicit' || policy.active_run !== true) {
      return { mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' };
    }

    if (!readToonflowPreparation(task)) return { mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' };
    const receipt = await inspectShipping({ pool: db, task });
    if (receipt?.schema_version === 'fleet-coding-shipping/v1' && receipt.status === 'requested'
      && Object.entries(identity).every(([key, value]) => receipt[key] === value)) return { mode: 'explicit', receipt };
  } catch {
    return { mode: 'held', code: 'TOONFLOW_SHIPPING_AUTHORITY_UNAVAILABLE' };
  }
  return { mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' };
}
