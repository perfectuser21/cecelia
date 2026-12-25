import { createRequire } from 'node:module';
import { lockBlockedMerge } from './blocked-merge-authority.js';
import { blockedHandoff, prepareBlockedMerge, verifyBlockedSnapshot, verifyHost, verifyBlockedReplay } from './blocked-merge-evidence.js';
import { verifyDirectorRuntime } from './director-runtime-proof.js';
import { checkDirectorHandoff, directorCompletion } from './director-completion.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { shippingTerminalMatches, usesShippingEvidence } from './shipping-evidence.js';
import { hasCompleteCodingPathwayEvidence, readShippingEvidence } from './coding-pathway-completion.js';
import { verifyCodingDelivery } from './coding-delivery-readback.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';

const grants = createRequire(import.meta.url)('./blocked-merge-grants.json');
const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{40}$/;
const PR = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;

function reject(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

async function githubPr(url) {
  const { stdout } = await run('gh', [
    'pr', 'view', url, '--json', 'url,state,mergedAt,headRefOid,baseRefName,headRefName,isCrossRepository,mergeCommit',
  ], { timeout: 10_000, maxBuffer: 65_536 });
  return JSON.parse(stdout);
}

function identity(task) {
  const verification = usesShippingEvidence(task.result) ? task.result.ship_candidate : task.result?.coding_pathway_verification;
  const match = PR.exec(verification?.pr_url ?? '');
  const base = usesShippingEvidence(task.result) ? readShippingEvidence(task)?.base : task.payload?.base_sha;
  const head = verification?.head_sha;
  if (!match || !SHA.test(base ?? '') || !SHA.test(head ?? '') || base === head
    || (task.payload?.base_repo ?? task.result?.ship_candidate?.repo) !== match[1]) reject('VERIFIED_MERGE_IDENTITY_INVALID');
  return { repo: match[1], pr: Number(match[2]), url: verification.pr_url, base, head };
}

function eligible(task, verifyCodingEvidence) {
  if (task?.status !== 'failed' || task.payload?.error_details?.type !== 'orphan_detected'
    || !verifyCodingEvidence(task)) reject('VERIFIED_MERGE_TASK_INELIGIBLE');
}

function replay(task) {
  const receipt = task?.result?.verified_merge_reconciliation;
  if (task?.status !== 'completed' || receipt?.contract_version !== 'verified-merge-reconciliation/v1'
    || receipt.task_id !== task.id || !SHA.test(receipt.merge_sha ?? '')) return null;
  if (usesShippingEvidence(task.result)) {
    const terminal = task.result.ship_terminal;
    if (!shippingTerminalMatches(task.result) || !hasCompleteCodingPathwayEvidence(task)
      || !['repo','pr_number','pr_url','head_sha','merge_sha'].every(key => receipt[key] === terminal[key])) {
      reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
    }
  }
  return { status: 'completed', merge_sha: receipt.merge_sha, replay: true, receipt };
}

export async function reconcileVerifiedMerge({
  pool,
  taskId, history, historyGrant = grants[taskId],
  verifyDelivery = verifyCodingDelivery, verifyDirector, verifyRuntime = verifyDirectorRuntime,
  readIndependent = readIndependentE2E,
  readPr = githubPr,
  verifyCodingEvidence = hasCompleteCodingPathwayEvidence,
  terminalHook = afterTerminalTransition,
} = {}) {
  if (!pool?.query || !pool?.connect || !UUID.test(taskId ?? '')) throw new TypeError('valid taskId and pool are required');
  const historical = history !== undefined;
  const direct = historical && historyGrant?.direct;
  const original = (await pool.query(
    'SELECT * FROM tasks WHERE id=$1', [taskId],
  )).rows[0];
  if (!original) reject('VERIFIED_MERGE_TASK_MISSING');
  const prior = replay(original);
  if (prior) {
    if (historical || ['blocked', 'queued'].includes(prior.receipt.source_status)) {
      const { receipt } = prior;
      const { handoff } = original.result;
      if (!historical || !historyGrant || historyGrant.id !== taskId || receipt.source_status !== (direct ? 'queued' : 'blocked')
        || receipt.source_error !== (direct ? 'expired_requeued' : 'PR_MERGE_UNVERIFIED') || receipt.snapshot !== historyGrant.snapshot
        || receipt.authority_id !== historyGrant.authority_id || receipt.authority_epoch !== historyGrant.authority_epoch
        || handoff?.task_id !== taskId || handoff.verdict !== 'PASS' || handoff.next_steps?.length !== 0
        || !handoff.artifacts?.pr_urls?.includes(receipt.pr_url)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
      if (direct && (receipt.direct?.decision_id !== direct.decision_id || receipt.direct?.receipt_id !== direct.receipt_id
        || receipt.direct?.brain_sha !== history?.deployment?.brain_sha || receipt.direct?.deployment_id !== history?.deployment?.deployment_id
        || original.project_id !== direct.project_id)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
      verifyBlockedReplay(original, historyGrant, history);
    }
    return prior;
  }
  const initial = historical ? prepareBlockedMerge(original, historyGrant, history) : original;
  if (!historical) eligible(initial, verifyCodingEvidence);
  else if (!hasCompleteCodingPathwayEvidence(initial)) reject('VERIFIED_MERGE_EVIDENCE_INVALID');

  const expected = identity(initial);
  const shipping = usesShippingEvidence(initial.result);
  if (direct && (!shipping || expected.base !== historyGrant.base_sha)) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  const proof = shipping ? readShippingEvidence(initial) : readIndependent(initial, expected, []);
  if (!proof || (shipping ? proof.pending_criteria.length !== 0 : proof.verdict !== 'PASS')) reject('VERIFIED_MERGE_EVIDENCE_INVALID');

  let observed;
  try { observed = await readPr(expected.url); } catch { reject('VERIFIED_MERGE_GITHUB_UNAVAILABLE'); }
  if (expected.repo === managedRepositories.TOONFLOW.repo
    && (!managedRepositories.matchesToonflowCodingPayload(initial.payload)
      || observed?.baseRefName !== managedRepositories.TOONFLOW.branch
      || observed?.headRefName !== initial.payload.branch || observed?.isCrossRepository !== false)) {
    reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  }
  const mergeSha = observed?.mergeCommit?.oid;
  if (observed?.url !== expected.url || observed.state !== 'MERGED'
    || observed.headRefOid !== expected.head || !SHA.test(mergeSha ?? '')
    || !Number.isFinite(Date.parse(observed.mergedAt ?? ''))) reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  if (!await verifyDelivery(initial, observed).catch(() => false)) reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  const terminal = initial.result?.ship_terminal;
  if (terminal && ((shipping && !shippingTerminalMatches(initial.result))
    || terminal.repo !== expected.repo || terminal.pr_number !== expected.pr
    || terminal.pr_url !== expected.url || terminal.head_sha !== expected.head
    || terminal.pr_state !== 'MERGED' || terminal.merge_sha !== mergeSha)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');

  const receipt = {
    contract_version: 'verified-merge-reconciliation/v1',
    task_id: taskId,
    source_status: original.status,
    source_error: direct ? 'expired_requeued' : historical ? 'PR_MERGE_UNVERIFIED' : 'orphan_detected',
    repo: expected.repo,
    pr_number: expected.pr,
    pr_url: expected.url,
    head_sha: expected.head,
    merge_sha: mergeSha,
    merged_at: new Date(observed.mergedAt).toISOString(),
    qa_run_id: proof.qa_run_id ?? null,
    qa_actor: proof.verifier ?? proof.qa_actor ?? null,
    reconciled_at: new Date().toISOString(),
  };
  const mergeResult = { verified_merge_reconciliation: receipt };
  if (historical) {
    Object.assign(receipt, {
      authority_id: historyGrant.authority_id, authority_epoch: historyGrant.authority_epoch,
      snapshot: historyGrant.snapshot, blocked_at: original.blocked_at, blocked_reason: original.blocked_reason,
      host: history,
    });
    mergeResult.handoff = blockedHandoff(initial, receipt);
  }
  if (shipping && !terminal) {
    mergeResult.ship_terminal = {
      schema_version: 1, task_id: taskId, actor: initial.result.ship_candidate.actor,
      repo: expected.repo, pr_number: expected.pr, pr_url: observed.url, head_sha: observed.headRefOid,
      pr_state: observed.state, merge_sha: mergeSha, pending_criteria: proof.pending_criteria,
    };
  }
  if (direct) {
    Object.assign(mergeResult, checkDirectorHandoff(initial, observed, mergeResult));
    receipt.previous_terminal = original.result.ship_terminal;
  } else {
    Object.assign(mergeResult, await directorCompletion(initial, observed, mergeResult, verifyDirector));
  }
  const client = await pool.connect();
  let completed;
  try {
    await client.query('BEGIN');
    let recovery;
    if (historical) {
      const locked = await lockBlockedMerge(client, historyGrant);
      verifyBlockedSnapshot(locked, historyGrant);
      verifyHost(locked.result.ship_candidate, historyGrant, history);
      if (direct) {
        const runtime = await verifyRuntime(locked, observed);
        if (runtime.brain_sha !== history.deployment.brain_sha || runtime.deployment_id !== history.deployment.deployment_id) {
          reject('DIRECTOR_RELEASE_UNVERIFIED');
        }
        receipt.direct = { ...runtime, receipt_id: direct.receipt_id, decision_id: direct.decision_id };
        recovery = await lockBlockedMerge(client, historyGrant);
        verifyHost(locked.result.ship_candidate, historyGrant, history);
      }
      if (initial !== original) {
        const linked = await client.query(
          "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1 AND status=$3",
          [taskId, JSON.stringify(initial.result.ship_candidate), original.status]);
        if (linked.rowCount !== 1) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
      }
    }
    const update = await finalizeTask(client, taskId, 'completed', {
      relay: false,
      onlyIfStatus: original.status,
      codingMergeProof: { prUrl: expected.url, headSha: expected.head, recovery },
      set: {
        pr_url: expected.url,
        pr_status: 'merged',
        pr_merged_at: receipt.merged_at,
        completed_at: 'now',
        ...(historical && { blocked_at: null, blocked_reason: null, blocked_detail: null }),
      },
      mergeResult,
      where: {
        sql: 'payload IS NOT DISTINCT FROM $1::jsonb AND result IS NOT DISTINCT FROM $2::jsonb',
        params: [JSON.stringify(initial.payload), JSON.stringify({ ...initial.result, ...(direct && { ship_terminal: original.result.ship_terminal }) })],
      },
      returning: ['result', 'pr_url', 'pr_status', 'pr_merged_at', 'completed_at'],
    });
    if (update.rowCount !== 1) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
    completed = update.task;
    if (shipping && (!shippingTerminalMatches(completed.result)
      || completed.result.ship_terminal.merge_sha !== mergeSha)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
    await client.query(
      "INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'verified_merge_reconciled',$2::jsonb,NOW())",
      [taskId, JSON.stringify(receipt)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await terminalHook(pool, taskId, 'completed', { sessionId: 'verified-merge-reconciliation' });
  return { status: completed.status, merge_sha: mergeSha, replay: false, receipt };
}
