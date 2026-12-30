import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { sha256 } from '../../scripts/native-agent/bundle.mjs';
import { managementAccess, managementOwner, managementProbe } from '../../scripts/native-agent/management.mjs';
import { CENTRAL_REPO } from '../lib/central-workflow-bundle.js';
import { nativeAgentOperation, nativeAgentReceipt } from '../lib/native-agent-protocol.js';
import { loadNativeAgentSettings } from '../lib/native-agent-settings.js';
import { nativeAgentTransport, resolveNativeAgentHost } from '../lib/native-agent-transport.js';
import { activityInvocationPrompt, assertSkillEnvelope } from '../orchestrator/skill-activity-adapter.js';
import { definitionDigest, uuid } from '../workflow-authoring/contracts.js';
import { independentReviewPrompt } from './independent-review.js';

const protocol = 'native-agent/v1';
const instructions = [
  '在管理只读沙盒用 "$CECELIA_MANAGEMENT_NODE" 调用 "$CECELIA_MANAGEMENT_ROOT" 下同版只读脚本。原件相对 "$CECELIA_MANAGEMENT_INPUTS" 目录，仅读取本单文件。禁止写盘或安装依赖。',
  '逐条核对本次活动的验收条件。区分完成核查和被查对象合格。没有实证不得宣称已发布、已应用或成本达标。'
].join('');
const machine = 'us-mac-m4';
const unavailable = 'transport_resource_unavailable';
const terminal = new Set(['completed','failed','timed_out','cancelled']);
const failure = (code, executionStopped) => Object.assign(Error(code), {executionStopped});

function manifest(envelope) {
  assertSkillEnvelope(envelope);
  if (envelope.mode !== 'released'||envelope.tenant_id !== managementOwner.tenant || !envelope.verifier) throw Error(unavailable);
  const paths = new Map();
  const revision = envelope.verifier.implementation.revision;
  function add(implementation, digest) {
    const {path} = implementation;
    if (implementation.kind !== 'skill' || implementation.repo !== CENTRAL_REPO || implementation.revision !== revision
      || (paths.has(path) && paths.get(path) !== digest)) throw Error(unavailable);
    paths.set(path, digest);
  }
  for (const a of envelope.activities) add(a.implementation, a.skill_sha256);
  add(envelope.verifier.implementation, envelope.verifier.sha256);
  return {revision, skills: Array.from(paths, ([path, digest]) => ({path, digest:'sha256:' + digest}))};
}

function remaining(deadline, signal) {
  const ms = Math.floor(deadline - Date.now());
  if (signal?.aborted || !Number.isSafeInteger(ms) || ms <= 0) throw Error('studio_activity_deadline');
  return ms;
}

// 将就绪与启动绑定到同一份主机、版本和文件清单，不缓存上轮观测。
async function resolveStudio(envelope, {env = process.env, resolveHost = resolveNativeAgentHost,
  transport = nativeAgentTransport, signal, deadline = Date.now() + 15000}) {
  const {management_model:model, default_thinking:thinking, release_root} = loadNativeAgentSettings(env);
  const source = manifest(envelope);
  const probe = {protocol, action:'management_ready', model, ...source};
  managementProbe(probe);
  const root = path.join(path.dirname(release_root), 'management', 'releases');
  const deployment = {BRAIN_NATIVE_AGENT_RELEASE_ROOT:root};
  for (const key of ['BRAIN_NATIVE_AGENT_MACHINE_ID','BRAIN_NATIVE_AGENT_BUNDLE_SHA256',
    'BRAIN_NATIVE_AGENT_CLI_PATH','BRAIN_NATIVE_AGENT_CONFIG_PATH']) {
    if (Object.hasOwn(env, key)) deployment[key] = env[key];
  }
  const host = await resolveHost(deployment);
  if (host.machine_id !== machine || host.transport !== undefined
    || typeof host.bundle_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(host.bundle_sha256))
    throw Error(unavailable);
  const ready = await transport(host, probe, {timeoutMs:Math.min(15000, remaining(deadline, signal))});
  remaining(deadline, signal);
  if (!equal(ready, {protocol, ready:true, bundle_sha256:host.bundle_sha256, model, ...source})) throw Error(unavailable);
  return {host, source, thinking, transport, proof:{machine_id:machine, transport:'native-agent', bundle_sha256:host.bundle_sha256, model}};
}

export async function probeStudio(envelope, options = {}) {
  try {
    const {proof} = await resolveStudio(envelope, options);
    return {ready:true, ...proof};
  } catch {
    return {ready:false, code:unavailable};
  }
}

function checkChild(child, envelope, {request, review}) {
  uuid(child.task_id, '子任务');
  uuid(child.run_id, '子运行');
  const {identity, skill} = request;
  const a = envelope.activities.find(item => item.key === identity.activity);
  const body = review ? request.subject : request;
  if (child.task_type !== 'research' || child.task_id === identity.task_id || child.run_id === identity.run_id
    || identity.envelope_sha256 !== envelope.envelope_sha256 || identity.tenant_id !== envelope.tenant_id
    || identity.input_sha256 !== envelope.input_sha256 || !equal(identity.target, envelope.target)
    || identity.slot_input_sha256 !== definitionDigest(body.input) || identity.skill_sha256 !== skill.sha256
    || a?.activity_contract?.validation?.kind !== 'independent' || !equal(body.contract, a.activity_contract))
    throw Error('studio_activity_binding_invalid');
  if (review) {
    const observation=body.execution_observation;
    if (!observation || observation.task_id !== identity.execution_task_id || observation.run_id !== identity.execution_run_id
      || identity.role !== 'validator' || !equal(skill, envelope.verifier) || identity.executed_skill_sha256 !== a.skill_sha256
      || !identity.execution_task_id || !identity.execution_run_id || identity.execution_task_id === child.task_id
      || identity.execution_run_id === child.run_id || identity.contract_sha256 !== definitionDigest(body.contract)
      || identity.outputs_sha256 !== definitionDigest(body.outputs) || identity.evidence_sha256 !== definitionDigest(body.evidence)
      || !equal(body.side_effects, []) || child.prompt !== independentReviewPrompt(request, child))
      throw Error('studio_validator_binding_invalid');
  } else if (identity.role !== undefined || !equal(skill, {content:a.skill_content, sha256:a.skill_sha256, implementation:a.implementation})
    || child.prompt !== activityInvocationPrompt(request)) throw Error('studio_activity_binding_invalid');
}

function observe(binding, value) {
  const row = nativeAgentReceipt(binding, value);
  if (row.status === 'rejected') return row;
  const originals = row.frozen.management_inputs_sha256;
  if (!/^[a-f0-9]{64}$/.test(originals) || (binding.review && (binding.review.input_set !== binding.request.input_set
    || binding.review.management_inputs_sha256 !== originals))) throw Error('studio_inputs_changed');
  if (row.actual_cli_model !== binding.request.model || row.frozen.management_revision !== binding.request.revision
    || row.frozen.management_input_set !== binding.request.input_set
    || row.frozen.management_skills_sha256 !== sha256(JSON.stringify(binding.request.skills))) throw Error('studio_release_changed');
  binding.frozen ??= {...row.frozen};
  binding.actual_cli_model ??= row.actual_cli_model;
  return row;
}

function finish(row, request, proof) {
  const text = row.result.final_text;
  const json = JSON.parse(text);
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw Error('studio_output_invalid');
  const events = row.result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const allowed = item => ['agent_message','reasoning','command_execution'].includes(item?.type)
    || (item?.type === 'tool_call' && ['exec','wait'].includes(item.tool));
  if (events[0]?.type !== 'thread.started' || events[1]?.type !== 'turn.started'
    || events.slice(2,-1).some(e => !['item.started','item.updated','item.completed'].includes(e.type)
      || !allowed(e.item))) throw Error('studio_output_invalid');
  const last = events.at(-1);
  const answer = events.at(-2);
  if (last?.type !== 'turn.completed' || answer?.type !== 'item.completed'
    || answer.item?.type !== 'agent_message' || answer.item.text?.trim() !== text.trim()) throw Error('studio_output_invalid');
  const usage = {};
  for (const key of ['input_tokens','cached_input_tokens','cache_write_input_tokens','output_tokens','reasoning_output_tokens']) {
    const value = last.usage?.[key];
    if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
  }
  const {task_id, run_id, input_digest, request_nonce, revision, access} = request;
  return {text, receipt:{...proof, protocol, task_id, run_id, input_digest, request_nonce, revision, access,
    actual_cli_model:row.actual_cli_model, status:row.status, execution_stopped:row.execution_stopped,
    commands:events.filter(e=>e.type==='item.completed'&&e.item?.type==='command_execution').map(({item})=>({
      command_sha256:sha256(item.command??''), exit_code:item.exit_code??null})),
    management_inputs_sha256:row.frozen.management_inputs_sha256,
    input_set:request.input_set, management_skills_sha256:row.frozen.management_skills_sha256, output_sha256:sha256(text),
    ...(Object.keys(usage).length ? {usage} : {})}};
}

async function cancel(binding, transport) {
  try {
    const row = observe(binding, await transport(binding.host, nativeAgentOperation(binding, 'cancel'), {timeoutMs:7000}));
    return terminal.has(row.status);
  } catch {
    return false;
  }
}

export async function submitStudioActivity(child, envelope, options = {}) {
  const {budget, signal, inputSet, onHeartbeat, pollMs = 1000} = options;
  let studio, binding;
  try {
    if (typeof inputSet !== 'string' || !/^[a-f0-9]{64}$/.test(inputSet)
      || !Number.isSafeInteger(child.timeout_ms) || child.timeout_ms <= 0) throw Error('studio_input_invalid');
    const now = Date.now();
    const limit = Math.min(child.timeout_ms, (budget?.max_duration_s ?? Infinity) * 1000);
    const deadline = Math.min(options.deadline ?? Infinity, now + limit);
    remaining(deadline, signal);
    checkChild(child, envelope, options);
    const {task_id, run_id} = child;
    const prompt=instructions+'\n\n'+(options.review?child.prompt:activityInvocationPrompt(options.request,{management:true}));
    studio = await resolveStudio(envelope, {...options, deadline});
    const request = {protocol, action:'start', ...managementOwner, ...studio.source, access:managementAccess, skill_ids:[],
      task_id, run_id, request_nonce:randomUUID(), prompt, input_set:inputSet, input_digest:sha256(prompt),
      model:studio.proof.model, thinking:studio.thinking, timeout_ms:remaining(deadline, signal), deadline_ms:Math.floor(deadline)};
    binding = {host:studio.host, request, review:options.review ? options.request.subject.execution_observation : null};
  } catch {
    throw failure('studio_activity_not_started', true);
  }

  const {host, request} = binding;
  const {transport, proof} = studio;
  let stopped = false, heartbeatAt = Date.now();
  try {
    // SSH 中断可能发生在远端启动之后。此后只读回同一运行，绝不重发 start。
    let operation = request;
    while (true) {
      const timeoutMs = Math.min(15000, remaining(request.deadline_ms, signal));
      let value;
      try { value = await transport(host, operation, {timeoutMs}); }
      catch { value = undefined; }
      if (value !== undefined) {
        const row = observe(binding, value);
        if (row.status === 'rejected' && operation === request) stopped = true;
        if (terminal.has(row.status)) stopped = true;
        if (row.status === 'rejected' || (stopped && row.status !== 'completed')) throw Error('studio_activity_failed');
        if (row.status === 'completed') {
          remaining(request.deadline_ms, signal);
          return finish(row, request, proof);
        }
      }
      if (onHeartbeat && Date.now() - heartbeatAt >= 5000) {
        remaining(request.deadline_ms, signal);
        await onHeartbeat({stage:'waiting_child_readback', child_task_id:request.task_id, child_run_id:request.run_id});
        heartbeatAt = Date.now();
      }
      operation = nativeAgentOperation(binding, 'inspect');
      await delay(Math.min(pollMs, remaining(request.deadline_ms, signal)), undefined, {signal});
    }
  } catch {
    if (!stopped) stopped = await cancel(binding, transport);
    throw failure(stopped ? 'studio_activity_failed' : 'studio_activity_unconfirmed', stopped);
  }
}
