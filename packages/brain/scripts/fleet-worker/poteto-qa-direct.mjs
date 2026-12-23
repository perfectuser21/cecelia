import { usesShippingEvidence } from '../../src/lib/shipping-evidence.js';
import { buildF1Evidence, readF1LayerObservations, validF1Authority } from '../../src/f1-authority-evidence/evidence.js';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { compareCli } from './poteto-qa-direct-tool.mjs';
import { prepareDirectCli } from './poteto-qa-direct-driver.mjs';
import { canRefreshIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { readShippingCandidate, codingPathwayCandidateVerification, readCodingSelection } from '../../src/lib/coding-pathway-completion.js';
import { CODING_MUTATION_TASK_TYPES } from '../../src/lib/task-type-registry.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CECELIA_QA_REPO } from './poteto-qa-cases.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
function assert(ok, reason) {
  if (!ok) throw new Error(`poteto_qa_${reason}`);
}

function checkPull(actual, pin) {
  assert(actual?.repo === pin.repo && actual?.pr === pin.pr && actual?.base === pin.base
    && actual?.head === pin.head && actual?.state === 'OPEN' && actual?.merged === false, 'pull_changed');
}

function readQaNativeTurn(stdout) {
  assert(text(stdout) && Buffer.byteLength(stdout) <= 4 * 1024 * 1024, 'native_stream_invalid');
  let rows;
  try { rows = stdout.trim().split('\n').map(line => JSON.parse(line)); }
  catch { throw new Error('poteto_qa_native_stream_invalid'); }
  const [thread, ...events] = rows;
  const startIndex = events.findIndex(event => event?.type === 'turn.started');
  const knownStartupNotice = event => event?.type === 'item.completed' && event.item?.type === 'error'
    && /^Model metadata for (?:`[a-z0-9._-]+`|'[a-z0-9._-]+') not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.$/.test(event.item.message ?? '');
  const turn = events.slice(startIndex + 1);
  const end = turn.pop();
  assert(thread?.type === 'thread.started' && matches(uuid, thread.thread_id) && startIndex >= 0
    && events.slice(0, startIndex).every(knownStartupNotice)
    && end?.type === 'turn.completed' && turn.every(event => /^item\.(started|updated|completed)$/.test(event?.type)
      && ['reasoning', 'agent_message'].includes(event.item?.type)), 'native_turn_invalid');
  const final = turn.findLast(event => event.type === 'item.completed' && event.item.type === 'agent_message');
  assert(text(final?.item.text), 'native_verdict_invalid');
  let assessment;
  try { assessment = JSON.parse(final.item.text); }
  catch { throw Error('poteto_qa_native_verdict_invalid'); }
  return { thread_id:thread.thread_id, events_sha256:hash(stdout), assessment };
}

const hash = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' && value.trim();
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function liveQaStageContext(task, pin, pull) {
  checkPull(pull, pin);
  const payload = task?.payload;
  const candidate = task?.result?.ship_candidate;
  const selection = readCodingSelection(task?.result?.coding_pathway_selection);
  assert(task?.id === pin.task_id && task.status === 'in_progress'
    && (CODING_MUTATION_TASK_TYPES.includes(task.task_type) || payload?.work_kind === 'coding_mutation')
    && payload?.repo === 'cecelia' && sha(payload.base_sha)
    && (!payload.base_repo || payload.base_repo === pin.repo) && /^cp-[a-zA-Z0-9_-]{1,120}$/.test(payload.branch ?? '')
    && candidate?.schema_version === 1 && candidate.repo === pin.repo && candidate.pr_number === pin.pr
    && candidate.head_sha === pin.head && candidate.pr_state === 'OPEN' && candidate.merged === false
    && candidate.pr_url === `https://github.com/${pin.repo}/pull/${pin.pr}`, 'candidate_changed');
  const verification = usesShippingEvidence(task.result) ? readShippingCandidate(task) : codingPathwayCandidateVerification(task);
  assert(verification?.actor === candidate.actor && text(candidate.actor) && candidate.actor === task.claimed_by,
    'candidate_unverified');
  const run = payload.current_run_id ?? null;
  assert(run === null ? task.executor_kind === 'headed-session' && payload.headed_manual === 'true'
    && task.task_type === 'dev' && payload.work_kind === 'coding_mutation'
    && matches(uuid, payload.routing_receipt_id) && (payload.mode == null || payload.mode === 'headed')
    : matches(uuid, run) && payload.mode !== 'headed', 'development_run_invalid');
  return {
    developmentActor: candidate.actor, developmentRunId: run, candidateRecordedAt: candidate.recorded_at,
    acceptance: [...selection.acceptance], identity: { criteria_sha256: hash(JSON.stringify(selection.acceptance)) },
    stagePending: verification.verdict === 'recorded' ? [...verification.pending_criteria] : [],
  };
}

function readComparison(stdout, receipt) {
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  const turn = events.findIndex(row => row.type === 'turn.started');
  const wrappers = new Set();
  const native = events.filter(({ type, item }, index) => {
    if (item?.type !== 'tool_call' || item.tool !== 'exec') return item?.type !== 'mcp_tool_call';
    if (index <= turn || !text(item.id)) throw Error('direct_qa_tool_unconfirmed');
    if (type === 'item.started' && !wrappers.has(item.id)) wrappers.add(item.id);
    else if (type !== 'item.completed' || !wrappers.delete(item.id)) throw Error('direct_qa_tool_unconfirmed');
    return false;
  });
  const tools = events.filter(row => row.item?.type === 'mcp_tool_call');
  const [start, end] = tools;
  if (tools.length !== 2 || start.type !== 'item.started' || end.type !== 'item.completed'
    || !text(start.item.id) || start.item.id !== end.item.id || !tools.every(({ item }) => item.server === 'direct' && item.tool === 'compare_cli')
    || end.item.status !== 'completed' || end.item.error || end.item.result?.content?.[0]?.text !== receipt
    || wrappers.size || turn < 1 || events.indexOf(start) <= turn || events.indexOf(end) >= events.length - 2
    || events.at(-2).item?.type !== 'agent_message' || events.at(-2).type !== 'item.completed') {
    throw Error('direct_qa_tool_unconfirmed');
  }
  const { thread_id, assessment } = readQaNativeTurn(native.map(row => JSON.stringify(row)).join('\n'));
  const { digest, evidence } = JSON.parse(receipt);
  if (hash(JSON.stringify(evidence)) !== digest || assessment?.digest !== digest
    || !isDeepStrictEqual(start.item.arguments, end.item.arguments)
    || !isDeepStrictEqual(end.item.arguments, {
      ...(Object.hasOwn(end.item.arguments, 'entry') && { entry: evidence.operation.entry }),
      ...(evidence.operation.evaluate !== undefined && { evaluate: evidence.operation.evaluate }),
      args: evidence.operation.args, stdin: evidence.operation.stdin })) {
    throw Error('direct_qa_evidence_mismatch');
  }
  return { thread_id, assessment, evidence, digest };
}

export async function verifyDirectCli(input, { ledger, actor, entry, image, runSession, authority }) {
  const { repo, pr, task_id, base, head, criteria_sha256 } = input ?? {};
  const pin = { repo, pr, task_id, base, head, criteria_sha256 };
  if (pin.repo !== CECELIA_QA_REPO || !Number.isSafeInteger(pin.pr) || pin.pr < 1
    || !sha(pin.base) || !sha(pin.head) || pin.head === pin.base
    || typeof pin.task_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pin.task_id)
    || !text(actor) || actor.trim() !== actor) throw Error('direct_qa_pin_invalid');

  async function current() {
    const task = await ledger.readTask(pin.task_id);
    const pull = await ledger.readPullRequest(pin.repo, pin.pr, { requireLiveBase: true });
    const context = liveQaStageContext(task, pin, pull);
    if (context.developmentActor.trim() === actor) throw Error('direct_qa_self_verification');
    if (task.result.coding_pathway_qa_failure
      || (task.result.independent_e2e && !canRefreshIndependentE2E(task, pin, authority))
      || context.stagePending.length || context.identity.criteria_sha256 !== pin.criteria_sha256
      || pull.base_ref !== 'refs/heads/main' || pull.head_ref !== task.payload.branch
      || !text(pull.head_ref)) throw Error('direct_qa_ineligible');
    const { intent, playbook, source_revision } = readCodingSelection(task.result.coding_pathway_selection);
    return { context, previous: structuredClone(task.result.independent_e2e), description: task.description ?? null, intent, playbook, source_revision, branch: pull.head_ref };
  }

  const before = await current();
  const runId = input.run_id === undefined ? randomUUID() : input.run_id;
  if (typeof runId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)
    || runId === before.context.developmentRunId) throw Error('direct_qa_run_invalid');
  const { acceptance } = before.context;
  const comparisons = [];
  const checks = [];
  const notes = [];
  let verdict = 'PASS';
  while (checks.length < acceptance.length) {
    const remaining = acceptance.slice(checks.length);
    const { stdout, receipt } = await runSession({ pin: structuredClone(pin), entry, image, runId,
      description: before.description, intent: before.intent, acceptance: [...remaining] },
    Object.freeze({ compareCli, prepareDirectCli }));
    const { thread_id, assessment, evidence, digest } = readComparison(stdout, receipt);
    const batch = assessment.checks;
    if (thread_id === before.context.developmentRunId || evidence.runId !== runId
      || !isDeepStrictEqual(evidence.pin, pin) || !text(evidence.operation.entry)
      || (entry !== undefined && evidence.operation.entry !== entry) || evidence.image !== image
      || evidence.base.revision !== pin.base || evidence.head.revision !== pin.head
      || ![evidence.base, evidence.head].every(run => Number.isInteger(run.code) && run.code >= 0 && run.code < 125
        && (text(run.stdout) || text(run.stderr)))) throw Error('direct_qa_evidence_mismatch');
    if (!['PASS', 'PASS+NOTES', 'FAIL'].includes(assessment.verdict)
      || (assessment.verdict === 'PASS+NOTES' && !text(assessment.notes))
      || !Array.isArray(batch) || !batch.length || batch.length > remaining.length
      || !batch.every((check, i) => check?.criterion === remaining[i]
        && typeof check.passed === 'boolean' && text(check.reason))) throw Error('direct_qa_verdict_invalid');
    if (!isDeepStrictEqual(before, await current())) throw Error('direct_qa_candidate_changed');
    comparisons.push({ thread_id, events_sha256: hash(stdout), digest, evidence, count: batch.length });
    checks.push(...batch);
    if (assessment.verdict === 'FAIL' || evidence.head.code !== 0 || batch.some(check => !check.passed)) {
      verdict = 'FAIL';
      break;
    }
    if (assessment.verdict === 'PASS+NOTES') {
      verdict = assessment.verdict;
      notes.push(assessment.notes);
    }
  }
  return { schema: 'poteto-direct-cli/v1', actor, ...comparisons[0], comparisons,
    binding: { development_actor: before.context.developmentActor, development_run_id: before.context.developmentRunId,
      ...(before.description !== null && { description_sha256: hash(before.description) }),
      intent_sha256: hash(before.intent), branch: before.branch, playbook: before.playbook, source_revision: before.source_revision },
    checks, notes: notes.join('\n'), verdict };
}

async function collectF1(pin, authority, probe, stdin, qa_run_id) {
  const input_sha256 = hash(stdin);
  const criteria = authority.layers.map(({ criterion }) => ({ criterion }));
  const observe = async revision => {
    const binding = { repo: pin.repo, task_id: pin.task_id, revision, candidate_revision: pin.head,
      qa_run_id, stdin_sha256: input_sha256 };
    const report = await probe({ ...binding, stdin, criteria, f1_authority: authority });
    if (Object.keys(binding).some(key => report?.[key] !== binding[key])
      || !Array.isArray(report.observations) || report.observations.length !== criteria.length)
      throw Error('direct_qa_probe_mismatch');
    return report.observations;
  };
  const base = readF1LayerObservations(authority, { head: pin.base, qa_run_id, input_sha256 }, await observe(pin.base), false);
  const head = buildF1Evidence(authority, { head: pin.head, qa_run_id, input_sha256 }, await observe(pin.head));
  return { f1_base_layers: base, f1_authority: head };
}

export async function collectDirectCli(pin, host) {
  const authority = await host.ledger.readAuthority(pin);
  if (authority?.digest !== pin.authority_digest
    || (authority !== null && (!validF1Authority(authority) || typeof host.probe !== 'function')))
    throw Error('direct_qa_authority_invalid');
  const report = await verifyDirectCli(pin, { ...host, authority });
  if (report.verdict === 'FAIL') throw Error('direct_qa_failed');
  const { evidence, actor, comparisons, checks, notes, verdict, binding } = report;
  const inputs = comparisons.map(({ evidence: pair }) => [pair.operation, pair.image]);
  const input = JSON.stringify(inputs.length === 1 ? inputs[0] : inputs);
  const input_sha256 = hash(input);
  const f1 = authority ? await collectF1(pin, authority, host.probe, input, evidence.runId) : null;
  if (!isDeepStrictEqual(authority, await host.ledger.readAuthority(pin)))
    throw Error('direct_qa_authority_changed');
  const runs = comparisons.map(({ evidence: pair, ...metadata }, index) => {
    const fingerprint = hash(JSON.stringify(inputs[index]));
    const summarize = run => ({ revision: run.revision, code: run.code, input_sha256: fingerprint,
      output_sha256: hash(JSON.stringify([run.stdout, run.stderr])) });
    return { ...metadata, base: summarize(pair.base), head: summarize(pair.head) };
  });
  return { schema_version: 'poteto-direct-cli-e2e/v1', ...evidence.pin, ...binding,
    actor, qa_run_id: evidence.runId, input_sha256,
    ...(runs.length === 1 ? runs[0] : { comparisons: runs }),
    ...f1,
    checks: checks.map(c => ({ ...(f1 && { input_sha256 }), criterion_sha256: hash(c.criterion), passed: c.passed, reason_sha256: hash(c.reason) })),
    verdict, ...(verdict === 'PASS+NOTES' && { notes: hash(notes) }) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { directHost } = await import('./poteto-qa-direct-session.mjs');
    const evidence = await collectDirectCli(JSON.parse(readFileSync(0, 'utf8')), directHost());
    process.stdout.write(JSON.stringify({ independent_e2e: evidence }) + '\n');
  } catch (error) {
    process.stderr.write((/^direct_qa_[a-z_]+$/.test(error.message) ? error.message : 'direct_qa_not_verified') + '\n');
    process.exitCode = 1;
  }
}
