import { readCodingSelection } from '../../src/lib/coding-pathway-completion.js';
import { canRefreshIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { createHash, createPublicKey, randomUUID, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { liveQaStageContext, readQaNativeTurn } from './poteto-qa-issuer.mjs';
import { mixedPlan, workspaceDirect } from './poteto-qa-mixed-plan.mjs';
import { CECELIA_QA_REPO, WORKSPACE_QA_REPO } from './poteto-qa-cases.mjs';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';
import { compareCli } from './poteto-qa-direct-tool.mjs';
import { prepareDirectCli } from './poteto-qa-direct-driver.mjs';
import { runDirectSession } from './poteto-qa-direct-session.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' && value.trim();
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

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

export async function verifyDirectCli(input, { ledger, actor, entry, image, runSession, publicKey, authority, stageApproval }) {
  const { repo, pr, task_id, base, head, criteria_sha256 } = input ?? {};
  const pin = { repo, pr, task_id, base, head, criteria_sha256 };
  if (![CECELIA_QA_REPO, WORKSPACE_QA_REPO].includes(pin.repo) || !Number.isSafeInteger(pin.pr) || pin.pr < 1
    || !sha(pin.base) || !sha(pin.head) || pin.head === pin.base
    || typeof pin.task_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pin.task_id)
    || !text(actor) || actor.trim() !== actor) throw Error('direct_qa_pin_invalid');

  async function current() {
    const task = await ledger.readTask(pin.task_id);
    const pull = await ledger.readPullRequest(pin.repo, pin.pr, { requireLiveBase: true });
    const context = liveQaStageContext(task, pin, pull);
    if (context.developmentActor.trim() === actor) throw Error('direct_qa_self_verification');
    if (pin.repo === WORKSPACE_QA_REPO && (!workspaceDirect(context) || task.result.workspace_protected_delivery_failure))
      throw Error('direct_qa_ineligible');
    const plan = mixedPlan(context);
    if (plan && (!isDeepStrictEqual(stageApproval?.mixed_plan, plan)
      || !isDeepStrictEqual(stageApproval.pending_criteria, context.stagePending)
      || !/^[a-f0-9]{64}$/.test(stageApproval.receipt_sha256))) throw Error('direct_qa_ineligible');
    if (task.result.qa_stage_seal || task.result.coding_pathway_qa_failure || (task.result.independent_e2e
      && !canRefreshIndependentE2E(task, pin, publicKey, authority))
      || (context.stagePending.length && !plan) || context.identity.criteria_sha256 !== pin.criteria_sha256
      || pull.base_ref !== 'refs/heads/main' || pull.head_ref !== task.payload.branch
      || !text(pull.head_ref)) throw Error('direct_qa_ineligible');
    const { intent, playbook, source_revision } = readCodingSelection(task.result.coding_pathway_selection);
    return { context, plan, previous: task.result.independent_e2e?.signature, description: task.description ?? null, intent, playbook, source_revision, branch: pull.head_ref };
  }

  const before = await current();
  const runId = input.run_id === undefined ? randomUUID() : input.run_id;
  if (typeof runId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)
    || runId === before.context.developmentRunId) throw Error('direct_qa_run_invalid');
  const { plan } = before;
  const acceptance = before.context.acceptance.map(item => item === plan?.criterion ? plan.before : item);
  const comparisons = [];
  const checks = [];
  const notes = [];
  let verdict = 'PASS';
  while (checks.length < acceptance.length) {
    const remaining = acceptance.slice(checks.length);
    const { stdout, receipt } = await runSession({ pin: structuredClone(pin), entry, image, runId,
      ...(plan && { mixed_plan: structuredClone(plan) }), description: before.description, intent: before.intent, acceptance: [...remaining] },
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
    binding: { ...(plan && { mixed_plan: plan, stage_approval_sha256: stageApproval.receipt_sha256 }),
      development_actor: before.context.developmentActor, development_run_id: before.context.developmentRunId,
      ...(before.description !== null && { description_sha256: hash(before.description) }),
      intent_sha256: hash(before.intent), branch: before.branch, playbook: before.playbook, source_revision: before.source_revision },
    checks, notes: notes.join('\n'), verdict };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { protectedFile } = await import('./poteto-qa-launch.mjs');
    const profile = JSON.parse(protectedFile('/usr/local/etc/cecelia/poteto-qa-direct.json'));
    const ledger = createPotetoQaLedger({ brainUrl: profile.brain_url,
      brainToken: protectedFile(profile.brain_token_file).trim(),
      githubToken: protectedFile(profile.github_token_file).trim() });
    const result = await verifyDirectCli(JSON.parse(readFileSync(0, 'utf8')), {
      ledger, actor: profile.actor, entry: profile.entry, image: profile.image,
      runSession: request => runDirectSession(request, profile),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.verdict === 'FAIL') process.exitCode = 1;
  } catch (error) {
    process.stderr.write((/^direct_qa_[a-z_]+$/.test(error.message) ? error.message : 'direct_qa_not_verified') + '\n');
    process.exitCode = 1;
  }
}


// 只消费本次实际调用的结果，禁止从文件或请求导入通过报告。原始输入和输出留在隔离端。
export async function issueDirectCli(pin, host, signingKey) {
  if (signingKey?.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519') throw Error('direct_qa_key_invalid');
  const report = await verifyDirectCli(pin, { ...host, publicKey: createPublicKey(signingKey) });
  if (report.verdict === 'FAIL') throw Error('direct_qa_failed');
  const { evidence, actor, comparisons, checks, notes, verdict, binding } = report;
  const inputs = comparisons.map(({ evidence: pair }) => [pair.operation, pair.image]);
  const input = JSON.stringify(inputs.length === 1 ? inputs[0] : inputs);
  const input_sha256 = hash(input);
  const f1 = host.collectF1 ? await host.collectF1(input, evidence.runId) : null;
  if ((f1 && !pin.authority_digest) || f1?.f1_authority?.authority_digest !== pin.authority_digest)
    throw Error('direct_qa_authority_invalid');
  const runs = comparisons.map(({ evidence: pair, ...metadata }, index) => {
    const fingerprint = hash(JSON.stringify(inputs[index]));
    const summarize = run => ({ revision: run.revision, code: run.code, input_sha256: fingerprint,
      output_sha256: hash(JSON.stringify([run.stdout, run.stderr])) });
    return { ...metadata, base: summarize(pair.base), head: summarize(pair.head) };
  });
  const claims = { schema_version: 'poteto-direct-cli-e2e/v1', ...evidence.pin, ...binding,
    actor, qa_run_id: evidence.runId, input_sha256,
    ...(runs.length === 1 ? runs[0] : { comparisons: runs }),
    ...f1,
    checks: checks.map(c => ({ ...(f1 && { input_sha256 }), criterion_sha256: hash(c.criterion), passed: c.passed, reason_sha256: hash(c.reason) })),
    verdict, ...(verdict === 'PASS+NOTES' && { notes: hash(notes) }) };
  const bytes = Buffer.from(JSON.stringify(claims));
  const body = bytes.toString('base64url');
  if (body.length > 65536) throw Error('direct_qa_oversize');
  const independent_e2e = Object.freeze({ body, signature: sign(null, bytes, signingKey).toString('base64url') });
  if (await host.ledger.writeProof({ task_id: evidence.pin.task_id, expected: evidence.pin, independent_e2e }) !== true)
    throw Error('direct_qa_write_unconfirmed');
  return independent_e2e;
}
