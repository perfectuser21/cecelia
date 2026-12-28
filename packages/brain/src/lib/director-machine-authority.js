import { isDeepStrictEqual } from 'node:util';
import { binding } from './managed-coding-exit-identity.js';
import { z } from 'zod';
import { codingScope, directorCodingAdmission, directorMachineScope, directorRequestOptions } from '../workflow-foundation/director.js';

const repo = 'perfectuser21/cecelia';

export async function machineAuthority(db, task, env = process.env) {
  const { id, area_id, project_id, title, description: goal, payload: p, result, claimed_by } = task;
  const c = result?.ship_candidate;
  if (task.status !== 'in_progress' || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || p?.director_request !== true || Object.hasOwn(p, 'director_read_policy') || result?.director_delivery
    || p.executor !== 'codex' || p.orchestrator !== 'codex-bridge' || p.work_kind !== 'coding_mutation'
    || p.repo !== 'cecelia' || p.base_repo !== repo || (p.base_ref != null && p.base_ref !== 'refs/heads/main')
    || !isDeepStrictEqual(p.map_scope, ['F1']) || !Array.isArray(p.depends_on)
    || !z.uuid().safeParse(p.current_run_id).success || !claimed_by || c?.actor !== claimed_by
    || c.current_run_id !== p.current_run_id || c.task_id !== id || c.repo !== repo
    || (c.branch != null && c.branch !== p.branch) || (task.pr_url && task.pr_url !== c.pr_url)) return null;

  const request_id = p.director_request_id;
  const { rows } = await db.query(`SELECT r.evidence,t.claimed_at,run.context->'coding_launch' AS coding_launch
    FROM tasks t JOIN work_routing_receipts r ON r.task_id=t.id
    JOIN task_runs run ON run.task_id=t.id AND run.run_id=t.payload->>'current_run_id'
      AND run.status='running' AND run.ended_at IS NULL
    JOIN work_routing_receipts first ON first.task_id=t.id AND first.anchor_generation=1
      AND first.source=r.source AND first.source_id=r.source_id
      AND first.evidence->'director_machine'=r.evidence->'director_machine'
    WHERE t.id=$1 AND t.area_id=$2 AND t.project_id=$3 AND t.title=$4 AND t.description=$5
      AND t.status='in_progress' AND t.task_type='codex_dev' AND t.executor_kind='external-worker'
      AND t.trigger_source='manual' AND t.prd_content IS NULL AND t.claimed_by=$6
      AND t.payload=$7::jsonb AND t.result=$8::jsonb
      AND r.source='api' AND r.source_id=$9 AND r.id::text=t.payload->>'routing_receipt_id'
      AND r.repo='cecelia' AND r.map_scope='["F1"]'::jsonb AND r.pipeline='agent_development'
      AND r.canonical_task_type='codex_dev' AND r.orchestrator='codex-bridge' AND r.work_kind='coding_mutation'
      AND NOT EXISTS (SELECT FROM work_routing_receipts next WHERE next.supersedes_receipt_id=r.id)
    FOR SHARE OF t,r,first,run`, [id, area_id, project_id, title, goal, claimed_by, p, result,
    `director:${area_id}:${project_id}:${request_id}`]);
  if (rows.length !== 1 || !binding({ ...task, ...rows[0] }, { allowCandidate: true })) return null;
  const { evidence } = rows[0];
  const frozen = evidence.director_machine;
  if (!Array.isArray(frozen?.depends_on) || !isDeepStrictEqual([...new Set(frozen.depends_on)], p.depends_on)
    || p.director_request_hash !== frozen.request_hash || p.branch !== evidence.branch
    || p.base_sha !== evidence.base_sha || p.base_ref !== evidence.base_ref
    || !isDeepStrictEqual(evidence.director_coding_scope, p.director_coding_scope)) return null;

  if ((evidence.director_model_selection || Object.hasOwn(p, 'director_request_options')) && (!evidence.director_model_selection
    || ['model', 'reasoning_effort', 'coding_task_type'].some(key => evidence.director_model_selection[key] !== p[key]))) return null;
  const options = directorRequestOptions(p);
  if (!options) return null;
  const request = { kind: 'coding', area_id, project_id, request_id, title, goal, depends_on: frozen.depends_on, ...options };
  const { grant } = await directorCodingAdmission(db, request, env, true);
  if (!grant) return null;
  let scope = await codingScope(db, request, grant);
  if (!isDeepStrictEqual(scope, p.director_coding_scope)) {
    if (p.director_coding_scope?.domain_version !== 1 || rows[0].coding_launch?.machine_id !== 'us-mac-m4') return null;
    const locked = await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('harness_attempt_machine:'||$1::text,0)) AS acquired", ['us-mac-m4']);
    if (locked.rows[0]?.acquired !== true) {
      const error = new Error('director_machine_authority_busy');
      error.code = 'DIRECTOR_MACHINE_AUTHORITY_BUSY';
      throw error;
    }
    const { hasScopedManagedCodingAuthority } = await import('./managed-project-dispatch.js');
    if (!await hasScopedManagedCodingAuthority(db, task)) return null;
    scope = p.director_coding_scope;
  }
  const current = await directorMachineScope(db, request, grant, scope);
  return current && isDeepStrictEqual({ ...current, task_id: id }, frozen) ? frozen : null;
}
