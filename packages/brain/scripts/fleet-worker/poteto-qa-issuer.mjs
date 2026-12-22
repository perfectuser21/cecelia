import { hasMainReadback, mixedPlan, workspaceDirect } from './poteto-qa-mixed-plan.mjs';
import {validF1Authority,readF1LayerObservations,buildF1Evidence} from '../../src/f1-authority-evidence/evidence.js';
import { createHash, createPublicKey, randomUUID, sign } from 'node:crypto';
import authorContract from './qa-author-contract.cjs';
import managedRepositories from './managed-coding-repositories.cjs';
import { isDeepStrictEqual } from 'node:util';
import { codingPathwayCandidateVerification, readCodingSelection } from '../../src/lib/coding-pathway-completion.js';
import { CODING_MUTATION_TASK_TYPES } from '../../src/lib/task-type-registry.js';
import { readToonflowMergedRevision } from '../../src/lib/central-toonflow-merge.js';
import { toonflowPostMergeContext, TOONFLOW_POST_MERGE_SCHEMA } from '../../src/lib/toonflow-post-merge-context.js';
import { casePin, isBuiltInQaRepository, isBoundProtectedCriterion, protectedCaseDefinition, selectProtectedCase } from './poteto-qa-cases.mjs';

const sha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repoName = /^[\w.-]+\/[\w.-]+$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function potetoQaObservationDigest({ repo, revision, qa_run_id, actor, stdin_sha256, observations }) {
  return hash(JSON.stringify([repo, revision, qa_run_id, actor, stdin_sha256,
    observations.map(item => [item.criterion, item.passed, hash(item.bytes)])]));
}

function assert(ok, reason) {
  if (!ok) throw new Error(`poteto_qa_${reason}`);
}

function checkProtectedCasePair(identity, base, head) {
  const { repo } = identity;
  const definition = protectedCaseDefinition(base.case_id, repo, base.criterion);
  const bound = isBoundProtectedCriterion(repo, base.criterion);
  if (!definition && !bound && !protectedCaseDefinition(head.case_id, repo, head.criterion)
    && !base.recipe && !head.recipe) return;
  if (bound) {
    const expected = selectProtectedCase(repo, base.criterion, base.recipe?.image,
      { task_id: identity.task_id, candidate_revision: identity.head });
    assert(definition && expected && base.case_pin.value === casePin(expected), 'recipe_binding_mismatch');
  }
  const mode = definition?.mode;
  const baseExit = mode === 'red-green' ? 1 : 0;
  assert(definition?.repo === repo && base.criterion === definition.criterion && head.criterion === definition.criterion
    && base.case_id === head.case_id
    && base.case_pin.value === head.case_pin.value
    && base.recipe?.mode === mode && head.recipe?.mode === mode
    && matches(/^sha256:[a-f0-9]{64}$/, base.recipe.image) && base.recipe.image === head.recipe.image
    && base.recipe.exit_code === baseExit && head.recipe.exit_code === 0
    && base.passed === (baseExit === 0) && head.passed === true
    && base.observation === `exit=${baseExit}` && head.observation === 'exit=0', 'recipe_observation_mismatch');
}

function checkPull(actual, pin) {
  assert(actual?.repo === pin.repo && actual?.pr === pin.pr && actual?.base === pin.base
    && actual?.head === pin.head && actual?.state === 'OPEN' && actual?.merged === false, 'pull_changed');
}

function taskBinding(task, pin, { base_ref: baseRef, head_ref: headRef }, developmentRun, criteriaHash) {
  const { ship_candidate: candidate } = task?.result ?? {};
  const selection = readCodingSelection(task?.result?.coding_pathway_selection);
  assert(task?.id === pin.task_id && task.status === 'in_progress'
    && (CODING_MUTATION_TASK_TYPES.includes(task.task_type) || task.payload?.work_kind === 'coding_mutation')
    && candidate?.schema_version === 1 && candidate.repo === pin.repo && candidate.pr_number === pin.pr
    && candidate.head_sha === pin.head && candidate.pr_state === 'OPEN' && candidate.merged === false
    && candidate.pr_url === `https://github.com/${pin.repo}/pull/${pin.pr}`, 'candidate_changed');
  if (!isBuiltInQaRepository(pin.repo)) {
    const payload = task.payload ?? {};
    assert(managedRepositories.isRegisteredCodingTask(task) && payload.base_repo === pin.repo
      && [pin.repo, pin.repo.split('/')[1]].includes(payload.repo) && payload.base_sha === pin.base
      && payload.base_ref === baseRef && managedRepositories.validBaseBranch(baseRef?.slice(11))
      && (criteriaHash === undefined || criteriaHash === authorContract.criteriaDigest(selection?.acceptance))
      && matches(uuid, developmentRun) && developmentRun === payload.current_run_id, 'registered_task_mismatch');
  } else if (developmentRun !== undefined || criteriaHash !== undefined
    || (pin.repo === managedRepositories.WORKSPACE_REPO && task.task_type === 'dev'
      && task.executor_kind === 'headed-session')) {
    assert(pin.repo === authorContract.headedRepo(task) && authorContract.headedAuthorTask(task)
      && (pin.repo !== managedRepositories.WORKSPACE_REPO || candidate.actor === task.claimed_by)
      && baseRef === 'refs/heads/main' && headRef === task.payload.branch
      && developmentRun === null && matches(/^[a-f0-9]{64}$/, criteriaHash)
      && criteriaHash === authorContract.criteriaDigest(selection?.acceptance), 'headed_task_mismatch');
  }
  const verification = codingPathwayCandidateVerification(task);
  assert(verification?.actor === candidate.actor && text(candidate.actor), 'candidate_unverified');
  const run = task.payload?.current_run_id ?? null;
  assert(run === null ? task.payload?.mode !== 'headless'
    : matches(uuid, run) && task.payload?.mode !== 'headed', 'development_run_invalid');
  const stagePending = [...(verification.verdict === 'recorded' ? verification.pending_criteria : [])];
  return {
    development_actor: candidate.actor,
    development_run_id: run,
    playbook: selection.playbook,
    source_revision: selection.source_revision,
    acceptance: [...selection.acceptance],
    stage_pending: stagePending,
    candidate_recorded_at: candidate.recorded_at,
  };
}

function stageContext(identity, binding) {
  const { task_id, repo, pr, base, head } = identity;
  return {
    identity: { task_id, repo, pr, base, head, criteria_sha256: authorContract.criteriaDigest(binding.acceptance) },
    acceptance: binding.acceptance,
    stagePending: binding.stage_pending,
    developmentActor: binding.development_actor,
    developmentRunId: binding.development_run_id,
    candidateRecordedAt: binding.candidate_recorded_at,
  };
}

export function usesScopedQaStage(pin) {
  return pin.repo === authorContract.CECELIA_REPO
    || (pin.repo === managedRepositories.WORKSPACE_REPO && pin.development_run_id === null);
}

export function liveQaStageContext(task, identity, pull) {
  checkPull(pull, identity);
  const explicitBinding = !isBuiltInQaRepository(identity.repo) || identity.repo === managedRepositories.WORKSPACE_REPO
    || authorContract.headedAuthorTask(task);
  const developmentRun = explicitBinding ? task.payload?.current_run_id ?? null : undefined;
  const criteriaHash = explicitBinding ? identity.criteria_sha256 : undefined;
  const binding = taskBinding(task, identity, pull, developmentRun, criteriaHash);
  assert(binding.development_actor === task.claimed_by, 'actor_changed');
  return stageContext(identity, binding);
}

export class InvalidQaMessageJson extends Error {
  constructor(threadId) {
    super('poteto_qa_native_verdict_invalid');
    this.thread_id = threadId;
  }
}

export function readQaNativeTurn(stdout) {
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
  catch { throw new InvalidQaMessageJson(thread.thread_id); }
  return { thread_id:thread.thread_id, events_sha256:hash(stdout), assessment };
}

function codexVerdict(stdout) {
  const {thread_id,events_sha256,assessment} = readQaNativeTurn(stdout);
  assert(['PASS', 'PASS+NOTES', 'FAIL'].includes(assessment?.verdict)
    && (assessment.verdict !== 'PASS+NOTES' || text(assessment.notes)), 'native_verdict_invalid');
  return { thread_id, events_sha256, verdict: assessment.verdict,
    evidence_sha256: assessment.evidence_sha256,
    ...(assessment.verdict === 'PASS+NOTES' ? { notes: assessment.notes } : {}) };
}

function checkExecution(result, request, inputHash, isHead) {
  const { repo, revision, qa_actor, qa_run_id, criteria } = request;
  assert(result?.provider === 'codex' && result.code === 0 && result.repo === repo && result.revision === revision
    && result.actor === qa_actor && result.qa_run_id === qa_run_id && result.stdin_sha256 === inputHash, 'execution_binding_invalid');
  const native = codexVerdict(result.stdout);
  assert(!isHead || native.verdict !== 'FAIL', 'head_verdict_failed');
  assert(Array.isArray(result.observations) && result.observations.length === criteria.length, 'observations_invalid');
  const outputs = criteria.map(({ criterion }, index) => {
    const item = result.observations[index];
    assert(item?.criterion === criterion && text(item.observation) && Buffer.isBuffer(item.bytes) && item.bytes.length > 0
      && (item.case_id === null || matches(/^[a-z][a-z0-9-]{0,63}$/, item.case_id))
      && item.case_pin?.kind === 'sha256' && matches(/^[a-f0-9]{64}$/, item.case_pin.value)
      && typeof item.passed === 'boolean' && (!isHead || item.passed), 'observation_invalid');
    return { observation: item.observation, sha256: hash(item.bytes), case_id: item.case_id, case_pin: item.case_pin };
  });
  assert(native.evidence_sha256 === potetoQaObservationDigest(result), 'native_evidence_mismatch');
  if(request.f1_authority)readF1LayerObservations(request.f1_authority,{head:revision,input_sha256:inputHash,qa_run_id},result.observations,isHead);
  return { native, outputs, observations: result.observations };
}

async function collectPremergeClaims({
  identity, binding, qaActor, stdin, pending, requestedRun, runRevision, readCurrent, stageApproval = null, authority = null,
}) {
  assert(qaActor !== binding.development_actor.trim(), 'actor_not_independent');
  assert([...pending].every(criterion => binding.stage_pending.includes(criterion)), 'pending_not_approved');
  const scopedPending = new Set(stageApproval?.pending_criteria ?? []);
  const actual = binding.acceptance.filter(criterion => !pending.has(criterion));
  assert(actual.length > 0, 'no_actual_criterion');
  assert(!authority || authority.layers.every(layer => !pending.has(layer.criterion)), 'f1_layer_pending');
  const criteria = Object.freeze([...new Set([...actual, ...(authority?.layers.map(layer => layer.criterion) ?? [])])]
    .map(criterion => ({ criterion })));
  const input = stdin;
  assert(text(input) && Buffer.byteLength(input) <= 1024 * 1024, 'input_invalid');
  const qaRun = requestedRun ?? randomUUID();
  assert(matches(uuid, qaRun) && qaRun !== binding.development_run_id, 'run_not_independent');
  const inputHash = hash(input);
  const execute = async (revision, isHead) => {
    const request = Object.freeze({ repo: identity.repo, task_id: identity.task_id, revision,
      candidate_revision: identity.head, qa_actor: qaActor, qa_run_id: qaRun, stdin: input, criteria, ...(authority && { f1_authority: authority }) });
    return checkExecution(await runRevision(request), request, inputHash, isHead);
  };
  const base = await execute(identity.base, false);
  const head = await execute(identity.head, true);
  assert(base.native.thread_id !== head.native.thread_id, 'reused_native_thread');
  await readCurrent();
  const { acceptance, stage_pending, candidate_recorded_at, ...development } = binding;
  let index = 0;
  const evidence = acceptance.map(criterion => {
    if (pending.has(criterion)) return { criterion, pending: 'after_merge',
      ...(scopedPending.has(criterion) && { stage_approval_sha256: stageApproval.receipt_sha256 }) };
    const offset = index++;
    checkProtectedCasePair(identity, base.observations[offset], head.observations[offset]);
    return { criterion, input_sha256: inputHash, base: base.outputs[offset], head: head.outputs[offset] };
  });
  return {
    schema_version: 'poteto-independent-e2e/v1', ...identity, ...development,
    qa_run_id: qaRun, qa_actor: qaActor, verdict: head.native.verdict,
    ...(authority ? { f1_authority: buildF1Evidence(authority, { head: identity.head, input_sha256: inputHash, qa_run_id: qaRun }, head.observations) } : {}),
    ...(stageApproval && { stage_approval_sha256: stageApproval.receipt_sha256 }),
    ...(head.native.notes ? { notes: head.native.notes } : {}), evidence,
    codex: { base: base.native, head: head.native },
  };
}

// Recovery uses the same checks as ordinary pre-merge QA, but returns unsigned
// claims. Only the recovery launcher can wrap them in its purpose-bound proof.
export function collectToonflowRecoveryQaClaims(binding, { qaActor, runRevision, readCurrent }) {
  const identity = {
    task_id: binding.task_id, repo: binding.repo, pr: binding.pr, base: binding.next_base, head: binding.next_head,
  };
  const { acceptance, stage_pending, playbook, source_revision, intent } = binding;
  const pending = new Set(stage_pending);
  assert(stage_pending.every(criterion => !isBoundProtectedCriterion(identity.repo, criterion)), 'recipe_phase_invalid');
  const stdin = JSON.stringify({ intent, acceptance, after_merge: stage_pending });
  assert(Buffer.byteLength(stdin) <= 1024 * 1024, 'input_invalid');
  return collectPremergeClaims({
    identity, qaActor, stdin, pending, runRevision, readCurrent,
    binding: { acceptance, stage_pending, playbook, source_revision,
      development_actor: binding.actor, development_run_id: binding.run_id },
  });
}

/**
 * 只供受保护的发布版本宿主调用，不是候选、模型、任务 payload 或 HTTP 的入口。
 * readPullRequest 必须走认证 GitHub，返回指定 PR 的 {repo, pr, base, head, state, merged}。
 * readTask 从 Brain 读取原单；writeProof 须按 expected 条件只写原单 result.independent_e2e，确认成功才返回 true。
 * runRevision 由宿主接线：固定 SHA 的实际验收发生在独立执行边界，返回可信探针读取的业务 observations。
 * Codex 只审阅，不执行候选代码；复用 prepareCodexSession 的 judge 隔离或等效边界。宿主直收子进程 JSONL，
 * 从受管账户和实际启动上下文确认 actor、revision、qa_run_id 和送入 stdin 的哈希，不接受工作区报告这些字段。
 * 受管账户须独立于开发账户；qaActor 是其规范身份，不是开发账户的别名或一次性的名字。
 * stdin 是两次运行完全相同的验收输入；运行版本通过隔离上下文提供，不得把 SHA 拼进 stdin。
 * 不把签名 KeyObject、任务写权限、GitHub 权限、宿主环境或写回函数交给执行器/候选。
 */
export async function issuePotetoQa({ pin, qaActor, stdin, afterMerge = [], formatStageInput }, {
  readPullRequest, readTask, runRevision, writeProof, signingKey, readStageApproval, readAuthority = async () => null, directCli: suppliedDriver, selectDirectCli, readIsolatedEvidence,
}) {
  const identity = Object.freeze({ task_id: pin?.task_id, repo: pin?.repo, pr: pin?.pr, base: pin?.base, head: pin?.head,
    ...(pin?.authority_digest === undefined ? {} : { authority_digest: pin.authority_digest }) });
  assert(identity.authority_digest === undefined || (identity.repo === authorContract.CECELIA_REPO &&
    matches(/^[a-f0-9]{64}$/, identity.authority_digest)), 'pin_invalid');
  assert(matches(uuid, identity.task_id) && matches(repoName, identity.repo) && Number.isSafeInteger(identity.pr)
    && identity.pr > 0 && matches(sha, identity.base) && matches(sha, identity.head) && identity.base !== identity.head, 'pin_invalid');
  assert(text(qaActor) && qaActor === qaActor.trim() && text(stdin) && Buffer.byteLength(stdin) <= 1024 * 1024
    && Array.isArray(afterMerge), 'input_invalid');
  assert(signingKey?.type === 'private' && signingKey.asymmetricKeyType === 'ed25519'
    && [readPullRequest, readTask, runRevision, writeProof].every(callback => typeof callback === 'function'), 'authority_invalid');
  const readBinding = async (beforeDirectWrite = false) => {
    const pull = await readPullRequest(identity.repo, identity.pr);
    checkPull(pull, identity);
    const task = await readTask(identity.task_id);
    // 探针运行期间可能另有结论。写入端仍须原子核对原单。
    if (beforeDirectWrite) {
      assert(!task?.result?.qa_stage_seal && !task?.result?.coding_pathway_qa_failure, 'task_changed');
    }
    const binding = taskBinding(task, identity, pull, pin.development_run_id, pin.criteria_sha256);
    return { binding, frozen: structuredClone(task.result.coding_pathway_selection),
      ...((suppliedDriver || selectDirectCli) && { previous: structuredClone(task.result.independent_e2e) }) };
  };
  const authority=await readAuthority(identity);
  assert(authority===null||validF1Authority(authority),'f1_authority_invalid');
  assert(authority?identity.authority_digest===authority.digest:identity.authority_digest===undefined,'f1_authority_pin_mismatch');
  const stageApprovalFor = binding => readStageApproval?.(stageContext(identity, binding)) ?? null;
  const original = await readBinding();
  const { binding } = original;
  assert(qaActor !== binding.development_actor.trim(), 'actor_not_independent');
  const context = stageContext(identity, binding);
  const plan = mixedPlan(context);
  const workspace = workspaceDirect(context);
  assert(!hasMainReadback(context) || workspace, 'direct_scope_invalid');
  const stageApproval = await stageApprovalFor(binding);
  assert(isDeepStrictEqual(stageApproval?.mixed_plan, plan ?? undefined), 'stage_plan_mismatch');
  assert(identity.repo !== managedRepositories.WORKSPACE_REPO || pin.development_run_id !== null
    || binding.stage_pending.every(criterion => stageApproval?.pending_criteria?.includes(criterion)), 'pending_not_approved');
  assert(stageApproval === null || matches(/^[a-f0-9]{64}$/, stageApproval.receipt_sha256), 'stage_receipt_invalid');
  const scopedPending = new Set(stageApproval?.pending_criteria ?? []);
  const pending = new Set([...afterMerge, ...scopedPending]);
  assert([...pending].every(criterion => !isBoundProtectedCriterion(identity.repo, criterion)), 'recipe_phase_invalid');
  assert([...pending].every(criterion => binding.stage_pending.includes(criterion)), 'pending_not_approved');
  // 受管入口只依据已核验的原单选择驱动，写入前再核对同一份绑定。
  const directCli = selectDirectCli ? selectDirectCli(binding.stage_pending, plan, workspace) : suppliedDriver;
  assert(!plan || directCli !== undefined, 'direct_scope_invalid');
  if (directCli !== undefined) {
    assert((identity.repo === authorContract.CECELIA_REPO
      || (workspace && pin.development_run_id === null))
      && pin.phase === undefined
      && (!authority || typeof readIsolatedEvidence === 'function') && matches(uuid, pin.run_id)
      && pin.run_id !== binding.development_run_id && (plan ? !afterMerge.length && isDeepStrictEqual(stageApproval.pending_criteria, binding.stage_pending)
        : !stageApproval && !pending.size && !binding.stage_pending.length),
      'direct_scope_invalid');
    const { issueDirectCli } = await import('./poteto-qa-direct.mjs');
    const ledger = { readTask, readPullRequest, writeProof: async payload => {
      assert(isDeepStrictEqual(await readBinding(true), original), 'task_changed');
      assert(isDeepStrictEqual(await readAuthority(identity), authority), 'f1_authority_changed');
      assert(isDeepStrictEqual(await stageApprovalFor(binding), stageApproval), 'stage_receipt_changed');
      return writeProof(payload);
    } };
    // F1 只取受管探针回执，模型不能传入检查结果或选择驱动。
    const collectF1 = authority && (async (input, qa_run_id) => {
      const input_sha256 = hash(input);
      const criteria = authority.layers.map(({ criterion }) => ({ criterion }));
      const observe = async revision => {
        const expected = { repo: identity.repo, task_id: identity.task_id, revision,
          candidate_revision: identity.head, qa_run_id, stdin_sha256: input_sha256 };
        const report = await readIsolatedEvidence({ ...expected, stdin: input, criteria, f1_authority: authority });
        assert(Object.keys(expected).every(key => report?.[key] === expected[key])
          && Array.isArray(report.observations) && report.observations.length === criteria.length,
          'probe_binding_invalid');
        return report.observations;
      };
      const base = readF1LayerObservations(authority, { head: identity.base, input_sha256, qa_run_id },
        await observe(identity.base), false);
      const head = buildF1Evidence(authority, { head: identity.head, input_sha256, qa_run_id },
        await observe(identity.head));
      return { f1_base_layers: base, f1_authority: head };
    });
    const directPin = binding.development_run_id && pin.criteria_sha256 === undefined
      ? { ...pin, criteria_sha256: authorContract.criteriaDigest(binding.acceptance) } : pin;
    return issueDirectCli(directPin, { actor: qaActor, ledger, collectF1, authority, stageApproval, entry: directCli.entry,
      image: directCli.image, runSession: directCli.runSession }, signingKey);
  }
  const input = stageApproval && formatStageInput ? formatStageInput(binding.acceptance.filter(criterion => pending.has(criterion))) : stdin;
  const proof = await collectPremergeClaims({
    identity, binding, qaActor, stdin: input, pending, stageApproval, authority, requestedRun: pin.run_id, runRevision,
    readCurrent: async () => {
      const current = await readBinding();
      assert(isDeepStrictEqual(current, original), 'task_changed');
      assert(isDeepStrictEqual(await stageApprovalFor(current.binding), stageApproval), 'stage_receipt_changed');
      assert(isDeepStrictEqual(await readAuthority(identity), authority), 'f1_authority_changed');
    },
  });
  const bytes = Buffer.from(JSON.stringify(proof));
  const body = bytes.toString('base64url');
  assert(body.length <= 65536, 'proof_too_large');
  const independent_e2e = Object.freeze({ body, signature: sign(null, bytes, signingKey).toString('base64url') });
  const expected = { ...identity, ...binding };
  assert(await writeProof({ task_id: identity.task_id, expected, independent_e2e }) === true, 'write_not_confirmed');
  return independent_e2e;
}

export async function issueToonflowPostMerge({ pin, qaActor }, {
  readTask, readGitHub, runRevision, writePostMergeProof, signingKey,
}) {
  assert(signingKey?.type === 'private' && signingKey.asymmetricKeyType === 'ed25519', 'authority_invalid');
  const publicKey = createPublicKey(signingKey);
  const readContext = async () => toonflowPostMergeContext(await readTask(pin.task_id), publicKey);
  const context = await readContext();
  assert(context && context.binding.task_id === pin.task_id && Object.entries(context.identity)
    .every(([key, value]) => pin[key] === value), 'post_merge_candidate_changed');
  assert(text(qaActor) && qaActor.trim() === qaActor && qaActor !== context.binding.development_actor, 'actor_not_independent');
  const qaRun = pin.run_id ?? randomUUID();
  assert(matches(uuid, qaRun) && qaRun !== context.preRun && qaRun !== context.binding.development_run_id, 'run_not_independent');

  const readMerge = () => readToonflowMergedRevision(context.identity, context.branch, readGitHub, context.mergeSha);
  const merged = await readMerge();
  const pinnedMerge = pin.merge_sha !== undefined || pin.merge_tree !== undefined;
  assert(merged && (!pinnedMerge || (pin.merge_sha === merged.merge_sha && pin.merge_tree === merged.merge_tree)),
    'post_merge_revision_unverified');
  assert(context.pending.every(criterion => !isBoundProtectedCriterion(pin.repo, criterion)), 'recipe_phase_invalid');
  const criteria = context.pending.map(criterion => ({ criterion }));
  const stdin = JSON.stringify({ intent: context.selection.intent, acceptance: context.pending, ...merged });
  const invocation = { repo: pin.repo, task_id: pin.task_id, revision: merged.merge_sha, candidate_revision: pin.head,
    qa_actor: qaActor, qa_run_id: qaRun, stdin, criteria };
  const inputHash = hash(stdin);
  const { native, outputs } = checkExecution(await runRevision(invocation), invocation, inputHash, true);
  assert(native.verdict === 'PASS' && outputs.every(item => item.case_id), 'post_merge_observation_unverified');
  assert(isDeepStrictEqual(await readMerge(), merged) && isDeepStrictEqual(await readContext(), context), 'post_merge_candidate_changed');

  const proof = { schema_version: TOONFLOW_POST_MERGE_SCHEMA, ...context.binding, ...merged,
    qa_run_id: qaRun, qa_actor: qaActor, input_sha256: inputHash, codex: native,
    evidence: outputs.map((item, index) => ({ criterion: criteria[index].criterion, ...item })) };
  const bytes = Buffer.from(JSON.stringify(proof));
  const body = bytes.toString('base64url');
  assert(body.length <= 65536, 'proof_too_large');
  const post_merge = Object.freeze({ body, signature: sign(null, bytes, signingKey).toString('base64url') });
  assert(await writePostMergeProof({ task_id: pin.task_id, ...merged, post_merge }) === true, 'write_not_confirmed');
  return post_merge;
}
