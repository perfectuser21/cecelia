import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rateLimit } from 'express-rate-limit';
import { transaction } from '../execution-directory/store.js';
import { assertNoNativeAgentOwner } from '../lib/native-agent-task-control.js';
import { isRetiredDevelopmentTask } from '../lib/task-type-registry.js';
import { hasConfiguredInternalAuth } from '../middleware/internal-auth.js';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const bindingFields = ['task_id', 'author_task_id', 'repo', 'pr', 'base', 'head', 'criteria_sha256',
  'development_run_id', 'failed_qa_run_id', 'criteria'];
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const conflict = () => Object.assign(Error('RETIRED_QA_CONFLICT'), { statusCode: 409 });

function validRequest(id, body) {
  const b = body?.binding;
  return uuid.test(id) && b && Object.keys(body).length === 4
    && Object.keys(b).length === bindingFields.length && bindingFields.every(key => Object.hasOwn(b, key))
    && typeof b.task_id === 'string' && uuid.test(b.task_id)
    && typeof body.reason === 'string' && body.reason.trim() && body.reason.length <= 1000
    && Number.isSafeInteger(body.row_version) && body.row_version >= 0
    && ['completed', 'failed'].includes(body.parent_status);
}

function matchesHistoricalCandidate(id, b) {
  if (b.author_task_id !== id || b.task_id === id || b.development_run_id !== null
    || b.repo !== 'perfectuser21/cecelia' || !Number.isSafeInteger(b.pr) || b.pr <= 0
    || typeof b.failed_qa_run_id !== 'string' || !uuid.test(b.failed_qa_run_id)
    || typeof b.head !== 'string' || typeof b.base !== 'string'
    || !sha.test(b.head) || !sha.test(b.base) || b.head === b.base
    || !Array.isArray(b.criteria) || !b.criteria.length || b.criteria.length > 64
    || new Set(b.criteria).size !== b.criteria.length
    || !b.criteria.every(c => typeof c === 'string' && c.trim() && Buffer.byteLength(c) <= 4096)
    || digest(b.criteria) !== b.criteria_sha256) return false;

  const h = digest(['poteto-qa-case-author/v1', b.task_id, null, b.repo, b.pr, b.base, b.head, b.criteria_sha256]);
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return id === `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function lockAuthor(db, id, request) {
  const { binding, parent_status } = request;
  if (!matchesHistoricalCandidate(id, binding)) throw conflict();
  const { rows: [child] } = await db.query(`
    SELECT c.status, c.row_version, c.task_type, c.payload, c.completed_at
    FROM tasks c JOIN tasks p ON p.id=c.parent_task_id
    JOIN work_routing_receipts r ON r.task_id=c.id AND r.id::text=c.payload->>'routing_receipt_id'
    WHERE c.id=$1 AND p.id=$2 AND p.status=$3 AND p.task_type='dev' AND p.executor_kind='headed-session'
      AND p.payload->>'repo'='cecelia' AND p.payload->>'work_kind'='coding_mutation'
      AND p.payload->>'headed_manual'='true'
      AND c.task_type='codex_test_gen' AND c.executor_kind='external-worker' AND c.trigger_source='child'
      AND c.payload->>'parent_task_id'=p.id::text AND c.payload->>'repo'='cecelia'
      AND c.payload->>'requested_task_type'=c.task_type AND c.payload->>'work_kind'='coding_review'
      AND r.source='child' AND r.source_id='poteto-qa-case-author:'||c.id::text
      AND r.repo='cecelia' AND r.work_kind='coding_review' AND r.canonical_task_type=c.task_type
      AND r.pipeline='code_review' AND r.router_version='work-router-v1'
      AND r.evidence @> $4::jsonb AND r.evidence->>'parent_routing_receipt_id'=p.payload->>'routing_receipt_id'
      AND NOT EXISTS (SELECT 1 FROM work_routing_receipts newer WHERE newer.supersedes_receipt_id=r.id)
      AND c.assigned_to IS NULL AND c.claimed_by IS NULL AND c.claimed_at IS NULL
      AND c.driver_heartbeat_at IS NULL AND c.payload->>'current_run_id' IS NULL
      AND c.payload->>'run_id' IS NULL AND NOT (c.payload ? 'headed_takeover')
    FOR UPDATE OF c,p,r NOWAIT`, [id, binding.task_id, parent_status, {
      owner: 'poteto:independent-qa-author', parent_task_id: binding.task_id, author_task_id: id,
      development_run_id: null, repo: binding.repo, pr: binding.pr, base: binding.base,
      head: binding.head, criteria_sha256: binding.criteria_sha256,
    }]);
  if (!child || !isRetiredDevelopmentTask(child)
    || !isDeepStrictEqual(child.payload.registered_qa_author, binding)) throw conflict();
  return child;
}

async function assertIdle(db, id) {
  await db.query("SET LOCAL lock_timeout = '250ms'");
  await db.query(`LOCK TABLE task_runs, initiative_runs, kernel_controller_sessions,
    harness_attempts, harness_attempt_cleanup_outbox, capacity_reservations, device_locks,
    callback_queue, harness_gaps, harness_gap_dependencies, task_dependencies, task_leases,
    headed_task_takeovers IN SHARE MODE NOWAIT`);
  await assertNoNativeAgentOwner(db, id);
  const { rows: [holds] } = await db.query(`SELECT
    EXISTS(SELECT 1 FROM task_runs WHERE task_id=$1 AND (ended_at IS NULL OR status IS NULL
      OR status NOT IN ('success','failed','timeout','cancelled')))
    OR EXISTS(SELECT 1 FROM initiative_runs WHERE current_task_id=$1 AND phase NOT IN ('done','failed'))
    OR EXISTS(SELECT 1 FROM kernel_controller_sessions WHERE task_id=$1 AND status='active')
    OR EXISTS(SELECT 1 FROM harness_attempts a JOIN initiative_runs r ON r.id=a.run_id
      WHERE r.current_task_id=$1 AND a.status NOT IN ('completed','completed_with_concerns','failed','cancelled'))
    OR EXISTS(SELECT 1 FROM harness_attempt_cleanup_outbox c JOIN initiative_runs r ON r.id=c.run_id
      WHERE r.current_task_id=$1 AND c.status<>'confirmed')
    OR EXISTS(SELECT 1 FROM capacity_reservations WHERE task_id=$1 AND status<>'released')
    OR EXISTS(SELECT 1 FROM device_locks WHERE locked_by=$1::uuid::text)
    OR EXISTS(SELECT 1 FROM callback_queue WHERE task_id=$1 AND processed_at IS NULL)
    OR EXISTS(SELECT 1 FROM harness_gaps WHERE source_task_id=$1 AND status<>'resolved')
    OR EXISTS(SELECT 1 FROM harness_gap_dependencies WHERE source_task_id=$1 AND status='pending')
    OR EXISTS(SELECT 1 FROM task_dependencies WHERE from_task_id=$1 AND edge_type='hard' AND status='pending')
    OR EXISTS(SELECT 1 FROM task_leases WHERE task_id=$1 AND released_at IS NULL)
    OR EXISTS(SELECT 1 FROM headed_task_takeovers WHERE task_id=$1) AS active`, [id]);
  if (holds.active !== false) throw conflict();
}

async function cancel(db, id, request) {
  const child = await lockAuthor(db, id, request);
  const audit = { ...request, actor: 'internal-service' };
  const { rows } = await db.query(`SELECT payload FROM task_events
    WHERE task_id=$1 AND event_type='retired_qa_cancelled'`, [id]);
  if (child.status === 'cancelled' && child.row_version === request.row_version + 1
    && rows.length === 1 && isDeepStrictEqual(rows[0].payload, audit)) {
    return { id, status: child.status, replayed: true };
  }
  if (rows.length || child.status !== 'queued' || child.completed_at !== null
    || child.row_version !== request.row_version) throw conflict();
  await assertIdle(db, id);
  const updated = await db.query(`UPDATE tasks SET status='cancelled', updated_at=now(),
      completed_at=now(), row_version=row_version+1,
      status_history=COALESCE(status_history,'[]'::jsonb) || jsonb_build_object(
        'source','retired_qa_cancelled','from','queued','to','cancelled','changed_at',now())
    WHERE id=$1 AND status='queued' AND row_version=$2 RETURNING status`, [id, request.row_version]);
  if (updated.rows[0]?.status !== 'cancelled') throw conflict();
  await db.query(`INSERT INTO task_events(task_id,event_type,payload)
    VALUES($1,'retired_qa_cancelled',$2)`, [id, audit]);
  return { id, status: 'cancelled', replayed: false };
}

export function registerRetiredQaCancelRoute(router, pool) {
  router.post('/:id/cancel-retired-qa', rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS), async (req, res) => {
    if (!hasConfiguredInternalAuth(req)) return res.status(401).json({ code: 'UNAUTHORIZED' });
    const { id } = req.params;
    if (!validRequest(id, req.body)) return res.status(400).json({ code: 'RETIRED_QA_INPUT_INVALID' });
    try {
      res.json(await transaction(pool, db => cancel(db, id, req.body)));
    } catch (error) {
      if (error.statusCode === 409 || ['55P03', '40P01', '40001'].includes(error.code)) {
        return res.status(409).json({ code: 'RETIRED_QA_CONFLICT' });
      }
      res.status(500).json({ code: 'RETIRED_QA_CANCEL_FAILED' });
    }
  });
}
