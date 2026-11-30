import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transaction } from '../execution-directory/store.js';
import { verifyAudioPlannedGitBaseline } from '../workflow-authoring/fixed-git-source.js';
import { AUDIO_PLANNED_SOURCE as source } from './audio-source-plan-policy.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns = 'request_id, scope_key, state, plan_sha256, plan, registered_at';
const failure = (code, status) => Object.assign(new Error(code), { code, status });

function validateRequestId(id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw failure('audio_source_request_invalid', 400);
}

function canonicalPlan(requestId) {
  return { request_id: requestId, ...source };
}

function planDigest(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

export async function readAudioSourcePlan(db, requestId, { lock = false } = {}) {
  validateRequestId(requestId);
  const { rows: [receipt] } = await db.query(
    `SELECT ${columns} FROM audio_source_plans WHERE request_id=$1${lock ? ' FOR UPDATE' : ''}`, [requestId],
  );
  if (!receipt) throw failure('audio_source_plan_not_found', 404);
  return receipt;
}

async function registeredPlan(db, input) {
  const { rows: [receipt] } = await db.query(
    `SELECT ${columns} FROM audio_source_plans WHERE scope_key=$1`, [source.scope_key],
  );
  if (!receipt) return null;
  if (receipt.request_id !== input.request_id) throw failure('audio_source_plan_conflict', 409);
  if (!isDeepStrictEqual(receipt.plan, input)) throw failure('audio_source_request_conflict', 409);
  return { replayed: true, receipt };
}

async function assertRegistrationContext(db) {
  const { maintainer } = source;
  const ownership = await db.query(
    `SELECT 1 FROM tasks t
     JOIN projects p ON p.id=t.project_id
     WHERE t.id=$1 AND t.project_id=$2 AND t.claimed_by=$3 AND t.claimed_at IS NOT NULL
       AND t.task_type='dev' AND t.status='in_progress' AND p.status='active'
     FOR SHARE OF t,p`,
    [maintainer.task_id, maintainer.project_id, maintainer.actor],
  );
  if (!ownership.rowCount) throw failure('audio_source_maintainer_claim_invalid', 409);
  await assertProductContext(db);
}

async function assertProductContext(db) {
  const { product, binding } = source;
  const project = await db.query(
    "SELECT 1 FROM projects WHERE id=$1 AND status IN ('planning','active') FOR SHARE",
    [product.project_id],
  );
  if (!project.rowCount) throw failure('audio_source_product_project_invalid', 409);

  const chain = await db.query(
    `SELECT 1 FROM capabilities c
     JOIN value_streams s ON s.id=c.parent_journey_id AND s.area_id=c.area_id
     JOIN areas a ON a.id=s.area_id
     WHERE c.id=$1 AND c.capability_code=$2 AND s.id=$3 AND a.id=$4
       AND c.status='active' AND s.status='active'
     FOR SHARE OF c,s,a`,
    [binding.capability_id, binding.capability_code, binding.value_stream_id, binding.area_id],
  );
  if (!chain.rowCount) throw failure('audio_source_capability_chain_invalid', 409);
}

export async function registerAudioSourcePlan(pool, input, gitOptions) {
  validateRequestId(input?.request_id);
  if (input.maintainer?.project_id !== source.maintainer.project_id ||
      input.product?.project_id !== source.product.project_id) {
    throw failure('audio_source_project_mismatch', 403);
  }
  const replay = await registeredPlan(pool, input);
  if (replay) return replay;
  const plan = canonicalPlan(input.request_id);
  if (!isDeepStrictEqual(input, plan)) throw failure('audio_source_plan_policy_mismatch', 409);
  await verifyAudioPlannedGitBaseline(gitOptions);
  const serialized = JSON.stringify(plan);
  const digest = planDigest(plan);

  return transaction(pool, async db => {
    const concurrentReplay = await registeredPlan(db, plan);
    if (concurrentReplay) return concurrentReplay;
    await assertRegistrationContext(db);
    const { rows: [receipt] } = await db.query(
      `INSERT INTO audio_source_plans (request_id, scope_key, plan_sha256, plan)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING ${columns}`,
      [plan.request_id, plan.scope_key, digest, serialized],
    );
    return receipt ? { replayed: false, receipt } : registeredPlan(db, plan);
  });
}


export async function readTrustedAudioSourcePlan(db, pointer, options) {
  const receipt = await readAudioSourcePlan(db, pointer.request_id, options);
  const plan = canonicalPlan(receipt.request_id);
  if (receipt.state !== 'planned' || receipt.scope_key !== source.scope_key
    || receipt.plan_sha256 !== pointer.plan_sha256 || receipt.plan_sha256 !== planDigest(plan)
    || !isDeepStrictEqual(receipt.plan, plan)) {
    throw failure('audio_source_plan_digest_mismatch', 409);
  }
  await assertProductContext(db);
  return receipt;
}
