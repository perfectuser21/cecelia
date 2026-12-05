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
  if ((pilotEnabled && (cutoffEnabled || typeof env[PILOT] !== 'string' || !INTENT_SOURCE.test(env[PILOT])))
    || (cutoffEnabled && !cutoff)) return { mode: 'held', code: 'TOONFLOW_SHIPPING_POLICY_INVALID' };

  try {
    if (pilotEnabled) {
      const { rows } = await db.query(`SELECT EXISTS (
        SELECT 1 FROM work_routing_receipts r WHERE r.task_id = t.id
          AND r.source = 'conversation' AND r.source_id = $2
          AND r.work_kind = 'coding_mutation' AND r.canonical_task_type = 'codex_dev'
      ) AS matches_pilot FROM tasks t WHERE t.id = $1`, [identity.task_id, env[PILOT]]);
      if (rows.length !== 1) return { mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' };
      if (rows[0].matches_pilot !== true) return { mode: 'legacy' };
    }
    // A pilot task has no cutoff and always requires explicit proof from its active run.
    // Compare timestamps in Postgres without trusting fields supplied in the request.
    const { rows } = await db.query(`
      SELECT CASE WHEN $3::timestamptz IS NOT NULL AND t.created_at < $3::timestamptz AND r.started_at < $3::timestamptz
                  THEN 'legacy' ELSE 'explicit' END AS mode
        FROM tasks t JOIN task_runs r ON r.task_id = t.id AND r.run_id = t.payload->>'current_run_id'
       WHERE t.id = $1 AND r.run_id = $2 AND t.status = 'in_progress' AND t.executor_kind = 'external-worker'
         AND r.status = 'running' AND r.ended_at IS NULL AND t.created_at <= r.started_at
         AND r.context->>'source' = 'executor' AND r.context->>'task_type' = 'codex_dev'
         AND r.context->>'executor' = 'codex-bridge'`, [identity.task_id, identity.run_id, cutoff]);
    const mode = rows.length === 1 && rows[0].mode;
    if (mode === 'legacy') return { mode };
    if (mode !== 'explicit') return { mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' };

    if (!readToonflowPreparation(task)) return { mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' };
    const receipt = await inspectShipping({ pool: db, task });
    if (receipt?.schema_version === 'fleet-coding-shipping/v1' && receipt.status === 'requested'
      && Object.entries(identity).every(([key, value]) => receipt[key] === value)) return { mode, receipt };
  } catch {
    return { mode: 'held', code: 'TOONFLOW_SHIPPING_AUTHORITY_UNAVAILABLE' };
  }
  return { mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' };
}
