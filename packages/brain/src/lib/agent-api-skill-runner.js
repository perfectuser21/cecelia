import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transaction } from '../execution-directory/store.js';
import { startRun, finishRun } from './task-run.js';
import { finalizeTask } from './task-terminal.js';
import { createAgentSkillBundleReader, hashAgentSkillBundle } from './agent-skill-bundle.js';
import { runOpenAIAgentWithSkill } from './openai-agents-client.js';

const SOURCE = 'agents-api-skill';
const error = code => Object.assign(new Error(code), { code });
const digest = value => createHash('sha256').update(value).digest('hex');
const validText = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const identityValid = s => s && typeof s === 'object' && !Array.isArray(s)
  && Object.keys(s).sort().join(',') === 'bundle_sha256,name,source_commit'
  && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s.name ?? '') && s.name.length <= 64
  && /^[a-f0-9]{40}$/.test(s.source_commit ?? '') && /^[a-f0-9]{64}$/.test(s.bundle_sha256 ?? '');
const cleanup = value => value === 'deleted' ? 'deleted' : 'unconfirmed';
const postgresCodes = new Set(['22P02', '23502', '23503', '23505', '23514', '40001', '40P01', '42703', '42883', '42P01', '55P03', '57014']);
const settlementCodes = new Set(['agent_skill_identity_conflict', 'agent_skill_owner_conflict', 'agent_skill_lease_invalid',
  'agent_skill_binding_conflict', 'agent_skill_run_conflict', 'agent_skill_input_invalid', 'agent_skill_settlement_failed']);
const diagnostic = cause => postgresCodes.has(cause?.code) ? { diagnostic_code: `postgres_${cause.code}` }
  : settlementCodes.has(cause?.code) ? { diagnostic_code: cause.code } : {};

async function lockTask(db, taskId, owner, tenantId, binding = null) {
  const task = (await db.query('SELECT *, claimed_at::text AS claim_epoch FROM tasks WHERE id=$1 FOR UPDATE', [taskId])).rows[0];
  if (!task || !validText(tenantId, 200) || task.tenant_id !== tenantId || task.payload?.tenant_id !== tenantId)
    throw error('agent_skill_identity_conflict');
  const terminal = ['completed', 'failed'].includes(task.status) && task.claimed_by === null && task.claim_epoch === null;
  const bound = binding && isDeepStrictEqual(binding.owner, owner) && isDeepStrictEqual(task.result?.agent_api_skill, binding);
  const owned = task.claimed_by === owner?.claimer && task.claim_epoch === owner?.claimEpoch;
  const unowned = task.claimed_by === null && task.claim_epoch === null;
  if (!owner || !validText(owner.claimer, 200) || !validText(owner.claimEpoch, 100)
      || (!terminal && !owned && !(bound && unowned))) throw error('agent_skill_owner_conflict');
  const lease = (await db.query(`SELECT task_id, released_at, lease_until > clock_timestamp() AS live FROM task_leases WHERE task_id=$1 AND claimer=$2 AND source='claim'
    AND claimed_at ${terminal || bound ? '=' : '>='} $3::timestamptz
    ${bound ? '' : terminal ? 'AND released_at IS NULL' : 'AND released_at IS NULL AND lease_until > clock_timestamp()'} FOR UPDATE`,
  [taskId, owner.claimer, owner.claimEpoch])).rows[0];
  if (!lease) throw error('agent_skill_lease_invalid');
  return { ...task, agent_skill_lease_live: lease.live !== false && !lease.released_at };
}

function snapshot(task) {
  const p = task.payload;
  const skill = p?.agent_api_skill;
  if (p?.execution_mode !== SOURCE || !identityValid(skill) || !validText(p.notion_page_id, 200)
      || !validText(task.description, 20000) || !validText(task.title, 2000)) throw error('agent_skill_input_invalid');
  return { task_id: task.id, tenant_id: task.tenant_id, notion_page_id: p.notion_page_id,
    title: task.title, body: task.description, skill: { ...skill } };
}

async function reserve(pool, input, deps) {
  return transaction(pool, async db => {
    const task = await lockTask(db, input.taskId, input.owner, input.tenantId);
    const frozen = snapshot(task);
    const existing = task.result?.agent_api_skill;
    if (existing) {
      if (!existing.run_id || !isDeepStrictEqual(existing.input, frozen)) throw error('agent_skill_binding_conflict');
      const run = (await db.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2 FOR UPDATE', [task.id, existing.run_id])).rows[0];
      if (!run || run.context?.source !== SOURCE || !isDeepStrictEqual(run.context?.agent_api_skill, frozen))
        throw error('agent_skill_run_conflict');
      return { existing: true, run, binding: existing, status: task.status };
    }
    if (task.status !== 'in_progress' || task.payload?.current_run_id || task.payload?.run_id)
      throw error('agent_skill_task_not_runnable');
    const other = await db.query('SELECT id FROM task_runs WHERE task_id=$1 AND ended_at IS NULL LIMIT 1', [task.id]);
    if (other.rows.length) throw error('agent_skill_run_conflict');
    // The reservation commit is the authorization point. A later revocation cannot recall
    // a committed reservation; an uncommitted or missing registration never authorizes it.
    const rows = (await db.query('SELECT name, status, metadata FROM skill_registry WHERE name=$1 FOR UPDATE', [frozen.skill.name])).rows;
    const registration = rows.length === 1 ? rows[0] : null;
    if (!registration || registration.status !== 'active' || registration.name !== frozen.skill.name
      || registration.metadata?.agent_api?.source_commit !== frozen.skill.source_commit
      || registration.metadata?.agent_api?.bundle_sha256 !== frozen.skill.bundle_sha256)
      throw error('agent_skill_registry_invalid');
    const bundle = await deps.resolveBundle(registration);
    if (!bundle || bundle.name !== frozen.skill.name || bundle.source_commit !== frozen.skill.source_commit
      || bundle.bundle_sha256 !== frozen.skill.bundle_sha256 || hashAgentSkillBundle(bundle.files) !== frozen.skill.bundle_sha256)
      throw error('agent_skill_bundle_invalid');
    const runId = deps.uuid();
    if (!validText(runId, 200)) throw error('agent_skill_run_invalid');
    const run = await deps.start({ taskId: task.id, runId, source: SOURCE, context: { agent_api_skill: frozen } },
      { pool: db, transactionClient: db, strict: true });
    if (!run?.id || run.created !== true || run.run_id !== runId) throw error('agent_skill_run_unrecorded');
    const binding = { run_id: runId, input: frozen, owner: { ...input.owner }, state: 'submitted_or_unknown' };
    const written = await db.query(`UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('agent_api_skill',$2::jsonb),
      updated_at=NOW() WHERE id=$1 AND result->'agent_api_skill' IS NULL RETURNING id`, [task.id, JSON.stringify(binding)]);
    if (written.rows.length !== 1) throw error('agent_skill_binding_conflict');
    return { existing: false, binding, bundle: { name: bundle.name, files: bundle.files } };
  });
}

async function settle(pool, input, binding, outcome, deps) {
  const events = [];
  const settled = await transaction(pool, async db => {
    const task = await lockTask(db, input.taskId, input.owner, input.tenantId, binding);
    if (!['in_progress', 'blocked', 'queued', 'paused'].includes(task.status) || !isDeepStrictEqual(task.result?.agent_api_skill, binding)
      || !isDeepStrictEqual(snapshot(task), binding.input)) throw error('agent_skill_binding_conflict');
    const run = (await db.query('SELECT * FROM task_runs WHERE task_id=$1 AND run_id=$2 FOR UPDATE', [task.id, binding.run_id])).rows[0];
    if (!run || run.ended_at || run.status !== 'running' || run.context?.source !== SOURCE
      || !isDeepStrictEqual(run.context?.agent_api_skill, binding.input)) throw error('agent_skill_run_conflict');
    if ((task.payload?.current_run_id && task.payload.current_run_id !== binding.run_id)
      || (task.payload?.run_id && task.payload.run_id !== binding.run_id)) throw error('agent_skill_run_conflict');
    const other = await db.query('SELECT id FROM task_runs WHERE task_id=$1 AND id<>$2 AND started_at >= $3 LIMIT 1', [task.id, run.id, run.started_at]);
    if (other.rows.length) throw error('agent_skill_run_conflict');
    const saved = { ...binding, state: outcome.state, ...outcome.receipt };
    const expired = task.status === 'in_progress' && !task.agent_skill_lease_live;
    if (expired) {
      await db.query(`UPDATE tasks SET status='blocked',blocked_at=NOW(),blocked_reason='needs_review',
        blocked_detail=jsonb_build_object('reason','agent_skill_lease_expired','execution_unknown',true),updated_at=NOW() WHERE id=$1`, [task.id]);
      task.status = 'blocked';
    }
    const held = ['paused', 'blocked', 'queued'].includes(task.status);
    if (outcome.state === 'uncertain') {
      if (held) {
        const result = await db.query(`UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('agent_api_skill',$2::jsonb),
          updated_at=NOW() WHERE id=$1 RETURNING id`, [task.id, JSON.stringify(saved)]);
        if (result.rows.length !== 1) throw error('agent_skill_settlement_failed');
        return { state: 'uncertain', run_id: binding.run_id, reason: outcome.reason, ...outcome.diagnostic };
      }
      const result = await db.query(`UPDATE tasks SET status='blocked',blocked_at=NOW(),blocked_reason='needs_review',
        blocked_detail=$2::jsonb,result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('agent_api_skill',$3::jsonb),updated_at=NOW()
        WHERE id=$1 RETURNING id`, [task.id, JSON.stringify({ reason: outcome.reason, run_id: binding.run_id, execution_unknown: true }), JSON.stringify(saved)]);
      if (result.rows.length !== 1) throw error('agent_skill_settlement_failed');
      return { state: 'uncertain', run_id: binding.run_id, reason: outcome.reason, ...outcome.diagnostic };
    }
    const status = outcome.state === 'success' ? 'success' : 'failed';
    const finished = await deps.finish({ runId: binding.run_id, status, error: outcome.reason, result: { agent_api_skill: outcome.receipt } },
      { pool: db, strict: true, emit: async (...event) => { events.push(event); } });
    if (!finished?.updated) throw error('agent_skill_settlement_failed');
    const event = events.length === 1 ? { eventType: events[0][0], source: events[0][1], payload: events[0][2] } : null;
    if (!event || event.eventType !== 'run.finished') throw error('agent_skill_settlement_failed');
    const delivery = { run: { state: 'pending', event }, task: held ? null : { state: 'pending', status: status === 'success' ? 'completed' : 'failed' } };
    if (held) {
      const result = await db.query(`UPDATE tasks SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('agent_api_skill',$2::jsonb,'agent_api_skill_delivery',$3::jsonb),
        updated_at=NOW() WHERE id=$1 RETURNING id`, [task.id, JSON.stringify(saved), JSON.stringify(delivery)]);
      if (result.rows.length !== 1) throw error('agent_skill_settlement_failed');
      return { state: outcome.state, run_id: binding.run_id, ...outcome.receipt, task_status: task.status };
    }
    const result = await finalizeTask(db, task.id, status === 'success' ? 'completed' : 'failed', {
      relay: false, onlyIfStatus: ['in_progress', 'blocked', 'queued'], set: { completed_at: 'now' },
      mergeResult: { agent_api_skill: saved, agent_api_skill_delivery: delivery },
    });
    if (result.rowCount !== 1) throw error('agent_skill_settlement_failed');
    return { state: outcome.state, run_id: binding.run_id, ...outcome.receipt };
  });
  return settled;
}

/** 调度方必须提供已认领的租约身份及可信租户；此入口不领取任务，也不重发已有预约。 */
export async function runAgentApiSkill(input, options = {}) {
  if (!input || Object.keys(input).some(k => !['taskId', 'tenantId', 'owner'].includes(k))) throw error('agent_skill_input_invalid');
  const pool = options.pool ?? (await import('../db.js')).default;
  if (typeof pool?.connect !== 'function' || typeof pool?.release === 'function') throw error('agent_skill_transaction_required');
  const config = options.readConfig ? options.readConfig() : {
    apiKey: process.env.OPENAI_AGENTS_API_KEY?.trim(), model: process.env.OPENAI_AGENTS_MODEL?.trim() || 'gpt-6-astra',
    bundleRoot: process.env.AGENT_SKILL_BUNDLE_ROOT,
  };
  if (!validText(config?.apiKey, 1000) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(config?.model ?? ''))
    throw error('agent_skill_not_configured');
  const deps = { uuid: options.uuid ?? randomUUID, start: options.startRun ?? startRun, finish: options.finishRun ?? finishRun,
    resolveBundle: options.resolveBundle ?? createAgentSkillBundleReader(config.bundleRoot),
  };
  const plan = await reserve(pool, input, deps);
  if (plan.existing) {
    const aligned = (plan.binding.state === 'success' && plan.status === 'completed' && plan.run.status === 'success' && plan.run.ended_at)
      || (plan.binding.state === 'failed' && plan.status === 'failed' && plan.run.status === 'failed' && plan.run.ended_at);
    return { state: aligned ? plan.binding.state : 'uncertain',
      run_id: plan.binding.run_id, task_status: plan.status, run_status: plan.run.status };
  }
  let outcome;
  try {
    const response = await (options.runAgent ?? runOpenAIAgentWithSkill)({ apiKey: config.apiKey, model: config.model,
      prompt: `${plan.binding.input.title}\n\n${plan.binding.input.body}`, timeoutMs: 120000 }, plan.bundle);
    if (!validText(response?.text, 65536) || !/^sess_[A-Za-z0-9_-]{1,128}$/.test(response?.sessionId ?? '')
      || !['deleted', 'unconfirmed'].includes(response.cleanupStatus)) throw error('agent_skill_receipt_invalid');
    outcome = { state: 'success', receipt: { skill_name: plan.binding.input.skill.name, output_text: response.text,
      session_id_sha256: digest(response.sessionId), cleanup_status: cleanup(response.cleanupStatus) } };
  } catch (cause) {
    const rejected = ['AGENTS_UPSTREAM_AUTH', 'AGENTS_UPSTREAM_RATE_LIMIT'].includes(cause?.code) && !cause?.sessionId;
    const failed = cause?.code === 'AGENTS_TURN_FAILED' || rejected;
    const reason = rejected ? (cause.code === 'AGENTS_UPSTREAM_AUTH' ? 'agent_upstream_auth' : 'agent_upstream_rate_limit') : failed ? 'agent_turn_failed' : cause?.code === 'AGENTS_TIMEOUT' ? 'agent_timeout' : 'agent_result_uncertain';
    outcome = { state: failed ? 'failed' : 'uncertain', reason, diagnostic: diagnostic(cause),
      receipt: { reason, cleanup_status: cleanup(cause?.cleanupStatus) } };
  }
  try { return await settle(pool, input, plan.binding, outcome, deps); }
  catch (cause) { return { state: 'uncertain', run_id: plan.binding.run_id, reason: 'agent_settlement_unconfirmed', ...diagnostic(cause) }; }
}
