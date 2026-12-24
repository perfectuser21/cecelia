import { directorCompletion } from './director-completion.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { shippingTerminalMatches, usesShippingEvidence } from './shipping-evidence.js';
import { hasCompleteCodingPathwayEvidence, readShippingEvidence } from './coding-pathway-completion.js';
import { verifyCodingDelivery } from './coding-delivery-readback.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';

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
  taskId,
  verifyDelivery = verifyCodingDelivery, verifyDirector,
  readIndependent = readIndependentE2E,
  readPr = githubPr,
  verifyCodingEvidence = hasCompleteCodingPathwayEvidence,
  terminalHook = afterTerminalTransition,
} = {}) {
  if (!pool?.query || !pool?.connect || !UUID.test(taskId ?? '')) throw new TypeError('valid taskId and pool are required');
  const initial = (await pool.query(
    'SELECT id,project_id,status,claimed_by,task_type,executor_kind,payload,result,description FROM tasks WHERE id=$1', [taskId],
  )).rows[0];
  if (!initial) reject('VERIFIED_MERGE_TASK_MISSING');
  const prior = replay(initial);
  if (prior) return prior;
  eligible(initial, verifyCodingEvidence);

  const expected = identity(initial);
  const shipping = usesShippingEvidence(initial.result);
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
    source_status: 'failed',
    source_error: 'orphan_detected',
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
  if (shipping && !terminal) {
    mergeResult.ship_terminal = {
      schema_version: 1, task_id: taskId, actor: initial.result.ship_candidate.actor,
      repo: expected.repo, pr_number: expected.pr, pr_url: observed.url, head_sha: observed.headRefOid,
      pr_state: observed.state, merge_sha: mergeSha, pending_criteria: proof.pending_criteria,
    };
  }
  Object.assign(mergeResult, await directorCompletion(initial, observed, mergeResult, verifyDirector));
  const client = await pool.connect();
  let completed;
  try {
    await client.query('BEGIN');
    const update = await finalizeTask(client, taskId, 'completed', {
      relay: false,
      onlyIfStatus: 'failed',
      codingMergeProof: { prUrl: expected.url, headSha: expected.head },
      set: {
        pr_url: expected.url,
        pr_status: 'merged',
        pr_merged_at: receipt.merged_at,
        completed_at: 'now',
      },
      mergeResult,
      where: {
        sql: 'payload IS NOT DISTINCT FROM $1::jsonb AND result IS NOT DISTINCT FROM $2::jsonb',
        params: [JSON.stringify(initial.payload), JSON.stringify(initial.result)],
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
