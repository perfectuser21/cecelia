import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolveGitHubToken } from '../github-credentials.js';
import { readToonflowMergedRevision } from './central-toonflow-merge.js';
import { shippingTerminalMatches, usesShippingEvidence } from './shipping-evidence.js';
import { readTaskCodingSelection, codingPathwayCompletionError, hasCompleteCodingPathwayEvidence, TOONFLOW_POST_MERGE_RECEIPT, TOONFLOW_POST_MERGE_RELAY } from './coding-pathway-completion.js';
import { verifyTaskCompletionPr } from './task-completion-pr.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { readToonflowPreparation, invalidToonflowFollowUp } from './toonflow-preparation.js';
import { reviewLinkLabels, TOONFLOW_LINK_REVIEW_PENDING, verifyToonflowLinks } from './toonflow-link-review.js';
import { buildHandoff } from '../handoff.js';
import { transaction } from '../execution-directory/store.js';
import { toonflowPostMergeContext, TOONFLOW_POST_MERGE_SCHEMA } from './toonflow-post-merge-context.js';
import { buildPostMergeEvidence } from './poteto-post-merge-proof.js';

const proofFormat = { schema: TOONFLOW_POST_MERGE_SCHEMA, receiptKey: TOONFLOW_POST_MERGE_RECEIPT };

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;

async function readGitHub(path) {
  const token = await resolveGitHubToken();
  const url = new URL(path, 'https://api.github.com/');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
  if (!response.ok) throw new Error('Toonflow 合并证据不可读');
  return response.json();
}

export async function saveToonflowPostMerge({ pool, taskId, proof }) {
  if (typeof taskId !== 'string' || !UUID.test(taskId)) throw new TypeError('invalid task');
  const { rows: [task] } = await pool.query(
    'SELECT id, status, executor_kind, claimed_by, task_type, description, payload, result FROM tasks WHERE id = $1', [taskId],
  );
  const context = toonflowPostMergeContext(task);
  if (!context || !proof) return null;
  const observed = await readToonflowMergedRevision(context.identity, context.branch, readGitHub, context.mergeSha);
  if (!observed) return null;
  const prior = task.result[TOONFLOW_POST_MERGE_RECEIPT];
  if (prior || task.result.coding_pathway_verification) {
    return isDeepStrictEqual(prior, proof) && hasCompleteCodingPathwayEvidence(task) ? observed : null;
  }
  const patch = buildPostMergeEvidence(task, context, observed, proof, proofFormat);
  if (!patch) return null;
  const { rows: [saved] } = await pool.query(
    `UPDATE tasks SET result = result || $2::jsonb, updated_at = NOW()
     WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3 AND executor_kind = 'external-worker'
       AND task_type = 'codex_dev' AND payload = $4::jsonb AND result = $5::jsonb RETURNING result`,
    [task.id, JSON.stringify(patch), task.claimed_by, JSON.stringify(task.payload), JSON.stringify(task.result)],
  );
  return saved && Object.entries(patch).every(([key, value]) => isDeepStrictEqual(saved.result?.[key], value)) ? observed : null;
}

const ACTOR = 'brain-toonflow-post-merge';
const RELAY_SCHEMA = 'toonflow-post-merge-relay/v1';

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key])]));
  }
  return value;
}

function handoffDigest(handoff) {
  return createHash('sha256').update(JSON.stringify(sortedJson(handoff))).digest('hex');
}

function completedHandoff(task, context, observed, url) {
  const prior = task.result.handoff;
  const preparation = readToonflowPreparation(task);
  if (invalidToonflowFollowUp(task)) return null;
  const completed = buildHandoff({ task_id: task.id, title: context.selection.intent, verdict: 'PASS',
    done: [`GitHub PR 已合并到 ${observed.merge_sha}，合并树 ${observed.merge_tree}`, ...context.selection.acceptance],
    artifacts: { pr_urls: [url], branch: context.branch }, next_steps: preparation?.next_steps,
  });
  if (prior == null) return completed;
  if (typeof prior !== 'object' || Array.isArray(prior) || (prior.task_id != null && prior.task_id !== task.id)
    || (prior.schema_version != null && prior.schema_version !== completed.schema_version)) return null;
  const priorUrls = Array.isArray(prior.artifacts?.pr_urls) ? prior.artifacts.pr_urls : [];
  const priorDone = Array.isArray(prior.done) ? prior.done : [];
  return { ...completed, ...prior, task_id: task.id, schema_version: completed.schema_version, verdict: 'PASS',
    created_at: text(prior.created_at) ? prior.created_at : completed.created_at,
    done: [...new Set([...priorDone, ...completed.done])],
    next_steps: preparation ? completed.next_steps : prior.next_steps ?? completed.next_steps,
    artifacts: { ...completed.artifacts, ...prior.artifacts, pr_urls: [...new Set([...priorUrls, url])] } };
}

function nativeContext(task) {
  const { ship_candidate: candidate } = task.result;
  const plan = readToonflowPreparation(task);
  const selection = readTaskCodingSelection(task, { allowReleasedClaim: true });
  if (task.result[TOONFLOW_POST_MERGE_RECEIPT] || !selection || !plan?.next_steps.length
    || !hasCompleteCodingPathwayEvidence(task)) return null;
  const { repo, pr_number: pr, head_sha: head } = candidate;
  const identity = { repo, pr, head, base: task.payload.base_sha };
  return { identity, branch: task.payload.branch, mergeSha: task.result.ship_terminal?.merge_sha, selection,
    binding: { task_id: task.id, ...identity, development_run_id: candidate.current_run_id,
      development_actor: candidate.actor, playbook: selection.playbook, source_revision: selection.source_revision } };
}

export async function finishToonflowPostMerge({ pool, task, readGitHub, verifyDelivery }) {
  const native = usesShippingEvidence(task.result);
  const context = native ? nativeContext(task) : toonflowPostMergeContext(task);
  if (!context) return false;
  const proof = task.result[TOONFLOW_POST_MERGE_RECEIPT];
  const observed = await readToonflowMergedRevision(context.identity, context.branch, readGitHub,
    context.mergeSha, { includePull: true });
  if (!observed) return false;
  if (!native) {
    if (!proof) return false;
    const expected = buildPostMergeEvidence(task, context, observed, proof, proofFormat);
    if (!expected || !isDeepStrictEqual(task.result.coding_pathway_verification, expected.coding_pathway_verification)) return false;
  }

  const { pull } = observed;
  const terminal = native ? { schema_version: 1, task_id: task.id, actor: task.claimed_by, repo: context.identity.repo,
    pr_number: context.identity.pr, pr_url: pull.html_url, head_sha: context.identity.head, pr_state: 'MERGED',
    merge_sha: observed.merge_sha, pending_criteria: [] } : { ...task.result.ship_terminal, pending_criteria: [] };
  if (native && task.result.ship_terminal && !isDeepStrictEqual(task.result.ship_terminal, terminal)) return false;
  if (!native && codingPathwayCompletionError(task, 'completed', { durablePostMerge: true, terminal })) return false;
  const mergedPr = await verifyTaskCompletionPr(task, { result: { ship_terminal: terminal } }, { durablePostMerge: true, verifyDelivery, readPr: async () => ({
    url: pull.html_url, state: 'MERGED', mergeCommit: { oid: observed.merge_sha }, mergedAt: pull.merged_at, headRefOid: pull.head.sha,
    baseRefName: pull.base.ref, headRefName: pull.head.ref, isCrossRepository: pull.base.repo.id !== pull.head.repo.id,
  }) });
  if (!mergedPr || mergedPr.headSha !== context.identity.head) return false;
  const handoff = completedHandoff(task, context, observed, mergedPr.url);
  if (!handoff) return false;
  const relay = { schema_version: RELAY_SCHEMA, state: 'pending', ...context.binding,
    merge_sha: observed.merge_sha, merge_tree: observed.merge_tree, ...(native ? {} : { post_merge_run_id: proof.qa_run_id }),
    handoff_sha256: handoffDigest(handoff) };
  const updated = await finalizeTask(pool, task.id, 'completed', {
    relay: false, onlyIfStatus: 'in_progress', durablePostMerge: true,
    codingMergeProof: { prUrl: mergedPr.url, headSha: mergedPr.headSha },
    set: { pr_url: mergedPr.url, pr_status: 'merged', pr_merged_at: mergedPr.mergedAt, completed_at: 'now' },
    mergeResult: { actor: ACTOR, merged: true, closed: false, pr_state: 'MERGED', pr_url: mergedPr.url,
      ship_terminal: terminal, handoff, [TOONFLOW_POST_MERGE_RELAY]: relay },
    where: {
      sql: `payload = $1::jsonb AND result = $2::jsonb AND claimed_by = $3
        AND executor_kind = 'external-worker' AND task_type = 'codex_dev'
        AND (payload->>'review_required' IS DISTINCT FROM 'true' OR review_status = 'approved')
        AND (pr_url IS NULL OR pr_url = $4)`,
      params: [JSON.stringify(task.payload), JSON.stringify(task.result), task.claimed_by, mergedPr.url],
    },
    returning: ['result'],
  });
  return updated.rowCount === 1 && updated.task?.status === 'completed'
    && isDeepStrictEqual(updated.task.result?.ship_terminal, terminal)
    && isDeepStrictEqual(updated.task.result?.handoff, handoff)
    && isDeepStrictEqual(updated.task.result?.[TOONFLOW_POST_MERGE_RELAY], relay);
}

function authorizedRelay(task, marker) {
  if (task?.status !== 'completed' || task.claimed_by != null || task.result?.actor !== ACTOR
    || marker?.schema_version !== RELAY_SCHEMA || marker.state !== 'pending' || marker.task_id !== task.id
    || !isDeepStrictEqual(task.result[TOONFLOW_POST_MERGE_RELAY], marker)) return false;
  const { handoff, ship_terminal: terminal } = task.result;
  const proof = task.result[TOONFLOW_POST_MERGE_RECEIPT];
  if (handoff?.task_id !== task.id || handoff.verdict !== 'PASS' || handoffDigest(handoff) !== marker.handoff_sha256
    || !Array.isArray(terminal?.pending_criteria) || terminal.pending_criteria.length !== 0
    || marker.merge_sha !== terminal.merge_sha || marker.post_merge_run_id !== proof?.qa_run_id) return false;

  if (usesShippingEvidence(task.result)) {
    const context = nativeContext(task);
    return context && shippingTerminalMatches(task.result)
      && Object.entries(context.binding).every(([key, value]) => marker[key] === value);
  }
  const frozen = { ...task, status: 'in_progress', claimed_by: marker.development_actor,
    result: { ...task.result, ship_terminal: { ...terminal,
      pending_criteria: task.result.coding_pathway_stage_verification?.pending_criteria } } };
  const context = toonflowPostMergeContext(frozen);
  if (!context || codingPathwayCompletionError(frozen, 'completed', { durablePostMerge: true })
    || !Object.entries(context.binding).every(([key, value]) => marker[key] === value)) return false;
  const expected = buildPostMergeEvidence(frozen, context, marker, proof, proofFormat);
  return Boolean(expected && isDeepStrictEqual(task.result.coding_pathway_verification, expected.coding_pathway_verification));
}

async function settleToonflowLinkReviews(db, task, marker, children, readGitHub) {
  const requested = task.result.handoff.next_steps.flatMap((step, index) => {
    const labels = reviewLinkLabels(step.link_review);
    return labels ? [{ labels, child: children.get(`handoff:${task.id}:${index}`) }] : [];
  });
  if (!requested.length) return true;
  if (requested.some(({ child }) => child.task_type !== 'data' || child.status !== 'blocked'
    || child.blocked_reason !== TOONFLOW_LINK_REVIEW_PENDING)) return false;

  const { ship_candidate: candidate } = task.result;
  const identity = { pr: candidate.pr_number, base: task.payload.base_sha, head: candidate.head_sha };
  const merged = await readToonflowMergedRevision(identity, task.payload.branch, readGitHub, marker.merge_sha);
  if (!merged || merged.merge_tree !== marker.merge_tree) return false;
  const reports = await Promise.all(requested.map(({ labels }) => verifyToonflowLinks({ readGitHub, merge: merged, labels })));
  for (const [index, report] of reports.entries()) {
    const { child } = requested[index];
    const { rows } = await db.query(`
      UPDATE tasks SET status = 'in_progress', started_at = COALESCE(started_at, NOW()),
        blocked_at = NULL, blocked_reason = NULL, blocked_until = NULL, blocked_detail = NULL
      WHERE id = $1 AND status = 'blocked' AND blocked_reason = $2 AND claimed_by IS NULL RETURNING id`,
    [child.id, TOONFLOW_LINK_REVIEW_PENDING]);
    if (rows.length !== 1) throw Error('toonflow_link_review_claim_changed');
    const passed = report.verdict === 'pass';
    const handoff = buildHandoff({ task_id: child.id, title: child.title, verdict: passed ? 'PASS' : 'FAIL',
      done: report.checks.filter(check => check.status === 'passed').map(check => check.label),
      not_done: report.checks.filter(check => check.status === 'failed').map(check => check.label),
      artifacts: { pr_urls: [candidate.pr_url] },
    });
    const receipt = await finalizeTask(db, child.id, passed ? 'completed_no_pr' : 'failed', {
      relay: false, onlyIfStatus: 'in_progress', set: { completed_at: 'now' },
      mergeResult: { actor: report.actor, link_review: report, handoff },
      returning: ['result'],
    });
    if (receipt.rowCount !== 1 || !isDeepStrictEqual(receipt.task?.result?.link_review, report)) {
      throw Error('toonflow_link_review_receipt_unconfirmed');
    }
  }
  return true;
}

export async function replayToonflowPostMergeRelay({ pool, taskId, readGitHub, afterCompletion = afterTerminalTransition }) {
  return transaction(pool, async db => {
    const { rows: [lock] } = await db.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('toonflow-post-merge-relay:' || $1::text, 0)) AS locked",
      [taskId],
    );
    if (!lock?.locked) return false;
    const read = async () => (await db.query(
      'SELECT id, status, executor_kind, claimed_by, task_type, description, payload, result FROM tasks WHERE id = $1', [taskId],
    )).rows[0];
    const before = await read();
    const marker = before?.result?.[TOONFLOW_POST_MERGE_RELAY];
    if (!authorizedRelay(before, marker)) return false;
    const preparation = readToonflowPreparation(before);
    if (invalidToonflowFollowUp(before) || (preparation
      && !isDeepStrictEqual(preparation.next_steps, before.result.handoff.next_steps))) return false;
    const outcome = await afterCompletion(pool, taskId, 'completed', { sessionId: ACTOR });
    if (outcome?.relayed !== true || !Array.isArray(outcome.relay?.skipped)
      || outcome.relay.skipped.some(step => step.error)) return false;
    const after = await read();
    if (!authorizedRelay(after, marker)) return false;
    if (!isDeepStrictEqual(preparation, readToonflowPreparation(after))) return false;
    const sources = preparation?.next_steps.map((_, index) => `handoff:${taskId}:${index}`) ?? [];
    if (sources.length) {
      const { rows } = await db.query(
        `SELECT receipt.source_id, child.id, child.title, child.task_type, child.status, child.blocked_reason
         FROM work_routing_receipts receipt
         JOIN tasks child ON child.id = receipt.task_id
         JOIN tasks parent ON parent.id = $2
         WHERE receipt.source = 'child' AND receipt.source_id = ANY($1::text[])
           AND child.parent_task_id = COALESCE(parent.parent_task_id, parent.id)
         FOR UPDATE OF child`,
        [sources, taskId],
      );
      const delivered = new Map(rows.map(row => [row.source_id, row]));
      if (!sources.every(source => delivered.has(source))
        || !await settleToonflowLinkReviews(db, after, marker, delivered, readGitHub)) return false;
    }
    const { rows: [saved] } = await db.query(
      `UPDATE tasks SET result = jsonb_set(result, '{toonflow_post_merge_relay}', $2::jsonb), updated_at = NOW()
       WHERE id = $1 AND status = 'completed' AND payload = $3::jsonb AND result = $4::jsonb RETURNING id`,
      [taskId, JSON.stringify({ ...marker, state: 'delivered' }), JSON.stringify(after.payload), JSON.stringify(after.result)],
    );
    if (saved?.id !== taskId && preparation?.next_steps.some(step => step.link_review)) {
      throw Error('toonflow_link_review_relay_changed');
    }
    return saved?.id === taskId;
  });
}
