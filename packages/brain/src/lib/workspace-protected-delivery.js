import { isDeepStrictEqual } from 'node:util';
import { buildHandoff } from '../handoff.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { isIsolatedRuntime } from '../runtime-safety.js';
import { inspectManagedWorkspaceShipping } from '../execution-directory/coding-worker.js';
import { transaction } from '../execution-directory/store.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { usesShippingEvidence } from './shipping-evidence.js';
import { readShippingEvidence, codingPathwayCandidateVerification, hasCompleteCodingPathwayEvidence, WORKSPACE_DELIVERY_FAILURE as FAILURE,
  WORKSPACE_DELIVERY_RECEIPT as RECEIPT, WORKSPACE_POST_MERGE_RECEIPT } from './coding-pathway-completion.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate } from './managed-github-candidate.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';
import { buildPostMergeEvidence } from './poteto-post-merge-proof.js';
import { recordWorkspaceShippingAuthority } from './task-run.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';

const REPO = 'perfectuser21/zenithjoy-workspace';
const REPO_ID = 1149378826;
const ROOT = 'repos/' + REPO;
const BASE = 'refs/heads/main';
const L3 = 'L3 Code Gate Passed';
const WORKFLOW = '.github/workflows/ci-l3-code.yml';
const ACTOR = 'brain-workspace-protected-delivery';
const postMergeFormat = { schema: 'poteto-workspace-post-merge/v1', receiptKey: WORKSPACE_POST_MERGE_RECEIPT };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const MAX_PER_PASS = 4;

async function createGitHubReader() {
  const token = await resolveGitHubToken();
  return async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(new URL(path, 'https://api.github.com/'), {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Workspace GitHub 交付读写未确认');
    return response.json();
  };
}

async function readAuthorizedTask(db, taskId, lock = false) {
  const { rows } = await db.query(`
    SELECT t.id, t.status, t.executor_kind, t.claimed_by, t.claimed_at, t.task_type, t.payload, t.result,
           r.context->'coding_launch' AS coding_launch,
           r.context->'workspace_shipping_authority' AS shipping_authority,
           r.status AS run_status, r.ended_at AS run_ended_at,
           to_jsonb(route) AS route_receipt
      FROM tasks t
      JOIN task_runs r ON r.task_id = t.id AND r.run_id = t.payload->>'current_run_id'
      JOIN LATERAL (SELECT id, repo, pipeline, work_kind, evidence FROM work_routing_receipts
        WHERE task_id = t.id ORDER BY anchor_generation DESC, created_at DESC LIMIT 1) route ON true
     WHERE t.id = $1 AND t.status = 'in_progress'
     ${lock ? 'FOR UPDATE OF t NOWAIT' : ''}`, [taskId]);
  return rows.length === 1 ? rows[0] : null;
}

function candidateIdentity(task, allowedHead) {
  const { payload, result, claimed_at: claimedAt, coding_launch: launch, route_receipt: route } = task ?? {};
  const candidate = result?.ship_candidate;
  if (task?.status !== 'in_progress' || task.executor_kind !== 'external-worker' || task.task_type !== 'codex_dev'
    || payload?.repo !== 'zenithjoy-workspace' || payload.base_repo !== REPO
    || (payload.base_ref != null && payload.base_ref !== BASE) || payload.work_kind !== 'coding_mutation'
    || !UUID.test(payload.current_run_id ?? '') || !UUID.test(payload.routing_receipt_id ?? '')
    || !SHA.test(allowedHead ?? '') || !SHA.test(payload.base_sha ?? '') || payload.base_sha === allowedHead || !isCanonicalTaskBranch(payload.branch)
    || !task.claimed_by || !Number.isFinite(Date.parse(claimedAt)) || candidate?.actor !== task.claimed_by || candidate.task_id !== task.id
    || candidate.repo !== REPO || candidate.head_sha !== allowedHead
    || !Number.isSafeInteger(candidate.pr_number) || candidate.pr_number <= 0
    || route?.id !== payload.routing_receipt_id || route.repo !== payload.repo || route.pipeline !== 'agent_development'
    || route.work_kind !== 'coding_mutation' || route.evidence?.branch !== payload.branch
    || route.evidence?.base_sha !== payload.base_sha
    || launch?.task_id !== task.id || launch.run_id !== payload.current_run_id
    || launch.repo !== REPO || launch.branch !== payload.branch || launch.machine_id !== 'us-mac-m4'
    || launch.account_id !== 'team6') return null;
  const accepted = launch.schema_version === 'fleet-coding-start/v1' && ['accepted', 'already_accepted'].includes(launch.status);
  const inspected = launch.schema_version === 'fleet-coding-inspect/v1' && ['submitted', 'running', 'exited'].includes(launch.status);
  if (!accepted && !inspected) return null;
  const pr = candidate.pr_number;
  const url = `https://github.com/${REPO}/pull/${pr}`;
  return { repo: REPO, pr, url, head: allowedHead, base: payload.base_sha, branch: payload.branch, run: payload.current_run_id,
    actor: task.claimed_by, claim_epoch: new Date(claimedAt).toISOString(), route_id: route.id };
}

function samePull(pull, target) {
  const knownRepo = repo => repo?.id === REPO_ID && repo.full_name === REPO;
  return pull?.number === target.pr && pull.html_url === target.url && pull.draft === false
    && knownRepo(pull.head?.repo) && knownRepo(pull.base?.repo)
    && pull.head.ref === target.branch && pull.head.sha === target.head
    && pull.base.ref === 'main' && pull.base.repo.default_branch === 'main';
}

async function readNativeAdmission(target, pull, read) {
  if (!Number.isSafeInteger(pull.changed_files) || pull.changed_files < 1 || pull.changed_files > 100) return false;
  const checkQuery = new URLSearchParams({ check_name: L3, filter: 'latest', per_page: '2' });
  const [protection, checks, baseWorkflow, headWorkflow, changes] = await Promise.all([
    read(ROOT + '/branches/main/protection'),
    read(`${ROOT}/commits/${target.head}/check-runs?${checkQuery}`),
    read(`${ROOT}/contents/${WORKFLOW}?ref=${target.base}`),
    read(`${ROOT}/contents/${WORKFLOW}?ref=${target.head}`),
    read(`${ROOT}/pulls/${target.pr}/files?per_page=100`),
  ]);
  const required = protection?.required_status_checks;
  const check = checks?.check_runs?.[0];
  return protection?.enforce_admins?.enabled === true && required?.strict === true
    && Array.isArray(required.checks) && required.checks.some(item => item?.context === L3 && item.app_id === 15368)
    && checks?.total_count === 1 && Array.isArray(checks.check_runs) && checks.check_runs.length === 1
    && check?.name === L3 && check.head_sha === target.head && check.app?.id === 15368
    && check.status === 'completed' && check.conclusion === 'success'
    && [baseWorkflow, headWorkflow].every(file => file?.type === 'file' && file.path === WORKFLOW && SHA.test(file.sha))
    && baseWorkflow.sha === headWorkflow.sha && Array.isArray(changes) && changes.length === pull.changed_files
    && changes.every(change => typeof change?.filename === 'string' && change.filename.length > 0
      && !change.filename.startsWith('.github/')
      && (change.previous_filename === undefined
        || (typeof change.previous_filename === 'string' && !change.previous_filename.startsWith('.github/'))));
}

async function observeMerge(target, read, { existingOnly = false } = {}) {
  const path = `${ROOT}/pulls/${target.pr}`;
  let pull = await read(path);
  let returnedSha;
  if (!samePull(pull, target)) return null;
  if (pull.state === 'closed' && pull.merged === true && !await readNativeAdmission(target, pull, read)) return null;
  if (pull.state === 'open') {
    if (existingOnly || pull.merged !== false || pull.mergeable !== true || pull.mergeable_state !== 'clean'
      || pull.base.sha !== target.base || !await readNativeAdmission(target, pull, read)) return null;
    const [current, main] = await Promise.all([read(path), read(ROOT + '/git/ref/heads/main')]);
    if (!samePull(current, target) || current.state !== 'open' || current.merged !== false
      || current.mergeable !== true || current.mergeable_state !== 'clean' || current.base.sha !== target.base
      || current.changed_files !== pull.changed_files || main?.ref !== BASE || main.object?.type !== 'commit' || main.object.sha !== target.base) return null;
    const reply = await read(path + '/merge', { method: 'PUT', body: { sha: target.head, merge_method: 'squash' } });
    if (reply?.merged !== true || !SHA.test(reply.sha ?? '')) return null;
    returnedSha = reply.sha;
    pull = await read(path);
  }
  if (!samePull(pull, target) || pull.state !== 'closed' || pull.merged !== true
    || !Number.isFinite(Date.parse(pull.merged_at)) || !SHA.test(pull.merge_commit_sha ?? '')
    || (returnedSha && returnedSha !== pull.merge_commit_sha)) return null;
  const [merge, head] = await Promise.all([
    read(`${ROOT}/git/commits/${pull.merge_commit_sha}`), read(`${ROOT}/git/commits/${target.head}`),
  ]);
  if (merge?.sha !== pull.merge_commit_sha || head?.sha !== target.head
    || !SHA.test(merge.tree?.sha ?? '') || !SHA.test(head.tree?.sha ?? '')
    || !Array.isArray(merge.parents) || !merge.parents.every(parent => SHA.test(parent?.sha ?? ''))) return null;
  const merged = { merge_sha: merge.sha, merge_tree: merge.tree.sha, merged_at: new Date(pull.merged_at).toISOString() };
  if (pull.base.sha !== target.base || merge.parents.length !== 1 || merge.parents[0]?.sha !== target.base) {
    return { ...merged, code: 'WORKSPACE_SQUASH_PARENT_MISMATCH', merge_parents: merge.parents.map(parent => parent.sha) };
  }
  if (merge.tree.sha !== head.tree.sha) return { ...merged, code: 'WORKSPACE_SQUASH_TREE_MISMATCH', head_tree: head.tree.sha };
  const main = await read(ROOT + '/git/ref/heads/main');
  if (main?.ref !== BASE || main.object?.type !== 'commit' || !SHA.test(main.object.sha ?? '')) return null;
  if (main.object.sha !== merge.sha) {
    const comparison = await read(`${ROOT}/compare/${merge.sha}...${main.object.sha}`);
    if (comparison?.status !== 'ahead' || comparison.merge_base_commit?.sha !== merge.sha) return null;
  }
  return merged;
}

function terminalResult(task, target, observed, pending) {
  return { schema_version: 1, task_id: task.id, actor: task.claimed_by, repo: REPO,
    pr_number: target.pr, pr_url: target.url, head_sha: target.head, pr_state: 'MERGED',
    merge_sha: observed.merge_sha, pending_criteria: pending };
}

function reviewerIdentity(review) {
  return review.verifier ? { verifier: review.verifier } : { qa_run_id: review.qa_run_id };
}

async function recordUnconfirmedMerge(db, task, target, observed, authorization) {
  const failure = { task_id: task.id, actor: ACTOR, repo: REPO, pr: target.pr, run_id: target.run,
    head: target.head, base: target.base, ...reviewerIdentity(authorization),
    owner_request_nonce: authorization.request_nonce, ...observed };
  if (task.result[FAILURE]) return 'merge_unconfirmed';
  const { rows: [after] } = await db.query(`
    UPDATE tasks SET result = jsonb_set(result, '{workspace_protected_delivery_failure}', $2::jsonb), updated_at = NOW()
     WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3 AND NOT (result ? 'workspace_protected_delivery_failure')
     RETURNING result`, [task.id, failure, task.claimed_by]);
  if (!isDeepStrictEqual(after?.result?.[FAILURE], failure)) throw Error('Workspace 合并异常回执回读不符');
  return 'merge_unconfirmed';
}

function workspacePostMergeEvidence(task, target, observed, authorization, pending, proof) {
  if (!proof) return null;
  const frozen = { ...task, result: { ...task.result, coding_pathway_verification: undefined } };
  const stage = codingPathwayCandidateVerification(frozen);
  if (!stage || !isDeepStrictEqual(stage.pending_criteria, pending)) return null;
  const { coding_pathway_selection: selection, ship_candidate: candidate } = task.result;
  const binding = { phase: 'post-merge', task_id: task.id, repo: target.repo, pr: target.pr, base: target.base, head: target.head,
    development_run_id: target.run, development_actor: target.actor,
    playbook: selection.playbook, source_revision: selection.source_revision,
    pre_merge_run_id: authorization.qa_run_id, owner_request_nonce: authorization.request_nonce,
    claim_epoch: target.claim_epoch, route_id: target.route_id };
  return buildPostMergeEvidence(task, { binding, pending, preRun: authorization.qa_run_id, stage, selection, candidate },
    observed, proof, postMergeFormat);
}

function mergeReceipt(task, target, observed, authorization) {
  return { task_id: task.id, actor: ACTOR, repo: REPO, pr: target.pr, branch: target.branch,
    run_id: target.run, head: target.head, base: target.base, ...reviewerIdentity(authorization), owner_request_nonce: authorization.request_nonce,
    ...observed };
}

async function settle(db, task, target, observed, authorization, { pending, complete }, { finalize }) {
  const priorTerminal = task.result.ship_terminal;
  const recorded = authorization.verifier && priorTerminal ? priorTerminal.pending_criteria : pending;
  if (!Array.isArray(recorded) || pending.some(item => !recorded.includes(item))) return 'held';
  const previousTerminal = terminalResult(task, target, observed, recorded);
  const receipt = mergeReceipt(task, target, observed, authorization);
  if ((task.result.ship_terminal && !isDeepStrictEqual(task.result.ship_terminal, previousTerminal))
    || (task.result[RECEIPT] && !isDeepStrictEqual(task.result[RECEIPT], receipt))) return 'held';

  const mergedPending = !complete && task.result.ship_terminal && task.result[RECEIPT];
  if (mergedPending && authorization.verifier) return 'merged_pending';
  const postMerge = mergedPending && workspacePostMergeEvidence(task, target, observed, authorization, pending,
    task.result[WORKSPACE_POST_MERGE_RECEIPT]);
  if (mergedPending && !postMerge) return 'merged_pending';
  if (!complete && !postMerge) {
    const { rows: [after] } = await db.query(`
      UPDATE tasks SET result = result || jsonb_build_object('ship_terminal', $2::jsonb, 'workspace_protected_delivery', $3::jsonb),
             updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress' AND claimed_by = $4
       RETURNING result`, [task.id, previousTerminal, receipt, task.claimed_by]);
    if (!isDeepStrictEqual(after?.result?.ship_terminal, previousTerminal)
      || !isDeepStrictEqual(after?.result?.[RECEIPT], receipt)) throw Error('Workspace 合并回执回读不符');
    return 'merged_pending';
  }

  const previous = task.result.handoff;
  if (previous && (previous.verdict !== 'PASS' || !Array.isArray(previous.next_steps)
    || (previous.task_id != null && previous.task_id !== task.id))) return 'held';
  if (postMerge) {
    const { rows: [after] } = await db.query(`
      UPDATE tasks SET result = result || $2::jsonb, updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3
       RETURNING result`, [task.id, postMerge, task.claimed_by]);
    if (!Object.entries(postMerge).every(([key, value]) => isDeepStrictEqual(after?.result?.[key], value))) {
      throw Error('Workspace 后置验收凭证回读不符');
    }
  }
  const terminal = terminalResult(task, target, observed, []);
  const handoff = previous ?? buildHandoff({ verdict: 'PASS', task_id: task.id,
    title: 'Workspace 受管候选已交付', done: ['同一候选的原生检查、独立验收和合并读回已确认'],
    next_steps: [{ kind: 'note', title: '完成，无下一步' }],
    artifacts: { pr_urls: [target.url], branch: target.branch },
  });
  const changed = await finalize(db, task.id, 'completed', {
    relay: false, onlyIfStatus: 'in_progress', codingMergeProof: { prUrl: target.url, headSha: target.head },
    set: { pr_url: target.url, pr_status: 'merged', pr_merged_at: observed.merged_at, completed_at: 'now' },
    mergeResult: { actor: ACTOR, ship_terminal: terminal, handoff, [RECEIPT]: receipt }, returning: ['result'],
  });
  if (changed.rowCount !== 1 || changed.task?.status !== 'completed'
    || !isDeepStrictEqual(changed.task.result?.ship_terminal, terminal)
    || !isDeepStrictEqual(changed.task.result?.handoff, handoff)
    || !isDeepStrictEqual(changed.task.result?.[RECEIPT], receipt)) throw Error('Workspace 结单回执回读不符');
  return 'completed';
}

function independentAssessment(task, target, { verifyCandidate, verifyIndependent, fullEvidence }) {
  const candidate = verifyCandidate(task, target);
  if (!candidate) return null;
  if (usesShippingEvidence(task.result)) {
    const report = readShippingEvidence(task);
    const bindings = task.result.ship_candidate.dod_evidence;
    if (!report || report.head_sha !== target.head || report.base !== target.base
      || !Object.keys(bindings).length || report.pending_criteria.some(key => Object.hasOwn(bindings, key))) return null;
    return { verifier: report.verifier, pending: report.pending_criteria, complete: !report.pending_criteria.length };
  }
  const stagePending = candidate.pending_criteria ?? task.result.coding_pathway_stage_verification?.pending_criteria ?? [];
  const proof = verifyIndependent(task, target, stagePending);
  if (proof?.verdict !== 'PASS' || !UUID.test(proof.qa_run_id ?? '')) return null;
  const pending = [...new Set([...stagePending, ...proof.pending_criteria])];
  const complete = pending.length === 0 && fullEvidence(task);
  if (!complete && pending.length === 0) return null;
  return { qa_run_id: proof.qa_run_id, pending, complete };
}

function authorizationReceipt(task, target, assessment, nonce) {
  if (!UUID.test(nonce ?? '')) return null;
  return { schema_version: 'workspace-shipping-authority/v1', task_id: task.id, run_id: target.run,
    repo: REPO, pr: target.pr, branch: target.branch, base: target.base, head: target.head,
    actor: target.actor, claim_epoch: target.claim_epoch, route_id: target.route_id,
    ...reviewerIdentity(assessment), request_nonce: nonce };
}

function hasLiveRun(task) {
  return task.run_status === 'running' && task.run_ended_at === null;
}

function matchesOwnerRequest(request, taskId, target) {
  return request?.schema_version === 'fleet-coding-shipping/v1' && request.status === 'requested'
    && request.task_id === taskId && request.run_id === target.run && request.repo === target.repo
    && request.branch === target.branch && request.pr === target.pr && request.base === target.base && request.head === target.head
    && UUID.test(request.request_nonce ?? '');
}

function deliveryPolicy(env) {
  if (isIsolatedRuntime(env)) return null;
  const taskId = env.POTETO_WORKSPACE_DELIVERY_TASK_ID;
  const head = env.POTETO_WORKSPACE_DELIVERY_HEAD;
  if (taskId === undefined && head === undefined) return {};
  return UUID.test(taskId ?? '') && SHA.test(head ?? '') ? { taskId, head } : null;
}

async function listCandidates(pool, cursor) {
  const { rows } = await pool.query(`
    SELECT t.id FROM tasks t
    JOIN task_runs r ON r.task_id = t.id AND r.run_id = t.payload->>'current_run_id'
    WHERE t.status = 'in_progress' AND t.task_type = 'codex_dev'
      AND t.executor_kind = 'external-worker' AND t.claimed_by IS NOT NULL
      AND t.payload->>'base_repo' = $1 AND t.result #>> '{ship_candidate,repo}' = $1
      AND NOT (t.result ? $2)
      AND ((t.result->'ship_candidate') ? 'dod_evidence'
        OR ((t.result->'independent_e2e') ? 'qa_run_id'
          AND (NOT (t.result ? 'ship_terminal') OR t.result ? $3)))
      AND ((r.status = 'running' AND r.ended_at IS NULL) OR r.context ? 'workspace_shipping_authority')
    ORDER BY CASE WHEN $4::uuid IS NULL OR t.id > $4::uuid THEN 0 ELSE 1 END, t.id
    LIMIT $5
  `, [REPO, FAILURE, WORKSPACE_POST_MERGE_RECEIPT, cursor, MAX_PER_PASS]);
  return rows;
}

export async function saveWorkspacePostMerge({ pool, taskId, proof, env = process.env, readGitHub }) {
  if (typeof taskId !== 'string' || !UUID.test(taskId)) throw new TypeError('invalid task');
  const policy = deliveryPolicy(env);
  if (!policy || (policy.taskId && policy.taskId !== taskId) || !proof) return null;
  return transaction(pool, async db => {
    const task = await readAuthorizedTask(db, taskId, true);
    const target = candidateIdentity(task, policy.head ?? task?.result?.ship_candidate?.head_sha);
    if (!target || task.result[FAILURE] || !task.result[RECEIPT] || !task.result.ship_terminal) return null;
    const assessment = independentAssessment(task, target, { verifyCandidate: verifyCodingMergeCandidate,
      verifyIndependent: readIndependentE2E, fullEvidence: hasCompleteCodingPathwayEvidence });
    const authorization = task.shipping_authority;
    if (!assessment?.pending.length || assessment.verifier || !authorization
      || !isDeepStrictEqual(authorization, authorizationReceipt(task, target, assessment, authorization.request_nonce))) return null;
    const candidates = await findCodingMergeCandidates(db, target, true, { lock: true });
    if (candidates.length !== 1 || candidates[0].id !== taskId) return null;
    const observed = await observeMerge(target, readGitHub ?? await createGitHubReader(), { existingOnly: true });
    if (!observed || observed.code || !isDeepStrictEqual(task.result[RECEIPT], mergeReceipt(task, target, observed, authorization))
      || !isDeepStrictEqual(task.result.ship_terminal, terminalResult(task, target, observed, assessment.pending))
      || !workspacePostMergeEvidence(task, target, observed, authorization, assessment.pending, proof)) return null;

    const stored = task.result[WORKSPACE_POST_MERGE_RECEIPT];
    if (stored !== undefined) return isDeepStrictEqual(stored, proof) ? observed : null;
    const { rows: [saved] } = await db.query(`
      UPDATE tasks SET result = jsonb_set(result, '{workspace_post_merge_verification}', $2::jsonb), updated_at = NOW()
       WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3
       RETURNING result->'workspace_post_merge_verification' AS proof`, [taskId, proof, task.claimed_by]);
    if (!isDeepStrictEqual(saved?.proof, proof)) throw Error('Workspace 后置验收接收回读不符');
    return observed;
  });
}

export function createWorkspaceProtectedDelivery({
  env = process.env, readGitHub,
  getCandidate = findCodingMergeCandidates, verifyCandidate = verifyCodingMergeCandidate,
  verifyIndependent = readIndependentE2E, inspectShipping = inspectManagedWorkspaceShipping,
  fullEvidence = hasCompleteCodingPathwayEvidence, finalize = finalizeTask, terminalHook = afterTerminalTransition,
} = {}) {
  const dependencies = { verifyCandidate, verifyIndependent, fullEvidence };
  let cursor = null;
  async function advance(pool, taskId, pinnedHead) {
    const initial = await readAuthorizedTask(pool, taskId);
    if (initial?.id !== taskId) return 'held';
    const head = pinnedHead ?? initial.result?.ship_candidate?.head_sha;
    const expected = candidateIdentity(initial, head);
    const assessment = expected && independentAssessment(initial, expected, dependencies);
    if (!assessment) return 'held';
    if (initial.result[FAILURE]) return 'merge_unconfirmed';

    const reload = async db => {
      const task = await readAuthorizedTask(db, taskId, true);
      if (task?.id !== taskId) return null;
      const target = candidateIdentity(task, head);
      if (!isDeepStrictEqual(target, expected)) return null;
      const candidates = await getCandidate(db, target, true, { lock: true });
      if (candidates.length !== 1 || candidates[0].id !== taskId) return null;
      const current = independentAssessment(task, target, dependencies);
      return isDeepStrictEqual(current, assessment) ? task : null;
    };

    let authority = initial.shipping_authority;
    if (authority && !isDeepStrictEqual(authority, authorizationReceipt(initial, expected, assessment, authority.request_nonce))) {
      return 'held';
    }
    // Read the current Worker request before a task row lock. A durable authorization
    // can reconcile a closed PR but never authorizes a new merge after the owner withdraws.
    let ownerRequest;
    if (hasLiveRun(initial) && !initial.result.ship_terminal) {
      try { ownerRequest = await inspectShipping({ pool, task: initial }); } catch { /* no live approval */ }
    }
    const liveApproval = matchesOwnerRequest(ownerRequest, taskId, expected);
    if (!authority) {
      if (!liveApproval) return 'held';
      authority = authorizationReceipt(initial, expected, assessment, ownerRequest.request_nonce);
      const saved = await transaction(pool, async db => {
        const task = await reload(db);
        if (!task || !hasLiveRun(task) || task.shipping_authority || task.result[FAILURE]) return false;
        const readback = await recordWorkspaceShippingAuthority({ taskId, runId: expected.run, authorization: authority },
          { transactionClient: db });
        if (!readback) return false;
        if (!isDeepStrictEqual(readback, authority)) throw Error('Workspace 原运行交付授权回读不符');
        return true;
      });
      if (!saved) return 'held';
    }

    const outcome = await transaction(pool, async db => {
      const task = await reload(db);
      if (!task || !isDeepStrictEqual(task.shipping_authority, authority)) return 'held';
      if (task.result[FAILURE]) return 'merge_unconfirmed';
      const read = readGitHub ?? await createGitHubReader();
      const existingOnly = !liveApproval || !hasLiveRun(task) || Boolean(task.result.ship_terminal);
      const observed = await observeMerge(expected, read, { existingOnly });
      if (!observed) return 'held';
      if (observed.code) return recordUnconfirmedMerge(db, task, expected, observed, authority);
      return settle(db, task, expected, observed, authority, assessment, { finalize });
    });
    if (outcome === 'completed') await terminalHook(pool, taskId, 'completed', { sessionId: ACTOR });
    return outcome;
  }

  return async pool => {
    const policy = deliveryPolicy(env);
    if (!policy) return 'disabled';
    if (policy.taskId) return advance(pool, policy.taskId, policy.head);
    const rows = await listCandidates(pool, cursor);
    if (rows.length) cursor = rows.at(-1).id;
    // Different candidates retain independent task locks. The protected base and head still gate each merge.
    const outcomes = await Promise.allSettled(rows.map(({ id }) => advance(pool, id)));
    return { evaluated: rows.length,
      completed: outcomes.filter(item => item.value === 'completed').length,
      pending: outcomes.filter(item => item.value === 'merged_pending').length,
      unavailable: outcomes.filter(item => item.status === 'rejected' || item.value === 'merge_unconfirmed').length };
  };
}
