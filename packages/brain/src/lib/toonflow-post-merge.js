import { createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolveGitHubToken } from '../github-credentials.js';
import { readToonflowMergedRevision } from './central-toonflow-merge.js';
import { codingPathwayCompletionError, hasCompleteCodingPathwayEvidence, TOONFLOW_POST_MERGE_RECEIPT } from './coding-pathway-completion.js';
import { verifyTaskCompletionPr } from './task-completion-pr.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { buildHandoff } from '../handoff.js';
import { toonflowPostMergeContext, TOONFLOW_POST_MERGE_SCHEMA } from './toonflow-post-merge-context.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ENCODING = /^[A-Za-z0-9_-]+$/;
const CASE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;

function readSignedProof(envelope, publicKey) {
  if (typeof envelope?.body !== 'string' || envelope.body.length > 65536 || !ENCODING.test(envelope.body)
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86 || !ENCODING.test(envelope.signature)) return null;
  try {
    const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
    const bytes = Buffer.from(envelope.body, 'base64url');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, Buffer.from(envelope.signature, 'base64url'))) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch { return null; }
}

function checkPostMergeProof(proof, expected, context) {
  const { binding, pending, preRun } = context;
  return proof?.schema_version === TOONFLOW_POST_MERGE_SCHEMA && Object.entries(binding).every(([key, value]) => proof[key] === value)
    && proof.merge_sha === expected.merge_sha && proof.merge_tree === expected.merge_tree
    && UUID.test(proof.qa_run_id ?? '') && proof.qa_run_id !== preRun && proof.qa_run_id !== binding.development_run_id
    && text(proof.qa_actor) && proof.qa_actor.trim() === proof.qa_actor && proof.qa_actor !== binding.development_actor
    && DIGEST.test(proof.input_sha256 ?? '') && proof.codex?.verdict === 'PASS'
    && UUID.test(proof.codex.thread_id ?? '') && DIGEST.test(proof.codex.events_sha256 ?? '')
    && Array.isArray(proof.evidence) && proof.evidence.length === pending.length
    && proof.evidence.every((item, index) => item?.criterion === pending[index] && text(item.observation)
      && DIGEST.test(item.sha256 ?? '') && CASE_ID.test(item.case_id ?? '') && item.case_pin?.kind === 'sha256'
      && DIGEST.test(item.case_pin.value ?? ''));
}

function buildPostMergeFields(task, context, merged, envelope, proof) {
  if (!checkPostMergeProof(proof, merged, context)) return null;
  const refs = proof.evidence.map(({ criterion, sha256 }, index) => ({ criterion, sha256,
    ref: `urn:cecelia:poteto-post-merge:${task.id}:${merged.merge_sha}:${index + 1}` }));
  const evidence = new Map([...context.stage.evidence, ...refs].map(item => [item.criterion, item]));
  const { actor, pr_url, head_sha, task_id, playbook, source_revision } = context.stage;
  const next = {
    [TOONFLOW_POST_MERGE_RECEIPT]: envelope,
    ship_candidate: { ...context.candidate, evidence: [...context.candidate.evidence,
      ...refs.map(({ ref, sha256 }) => ({ path: ref, sha256 }))] },
    coding_pathway_verification: { actor, pr_url, head_sha, task_id, playbook, source_revision,
      verdict: 'pass', evidence: context.selection.acceptance.map(criterion => evidence.get(criterion)) },
  };
  return hasCompleteCodingPathwayEvidence({ ...task, result: { ...task.result, ...next } }) ? next : null;
}

async function readGitHub(path) {
  const token = await resolveGitHubToken();
  const url = new URL(path, 'https://api.github.com/');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
  if (!response.ok) throw new Error('Toonflow 合并证据不可读');
  return response.json();
}

export async function saveToonflowPostMerge({ pool, taskId, envelope, publicKey }) {
  if (typeof taskId !== 'string' || !UUID.test(taskId)) throw new TypeError('invalid task');
  const { rows: [task] } = await pool.query(
    'SELECT id, status, executor_kind, claimed_by, task_type, payload, result FROM tasks WHERE id = $1', [taskId],
  );
  const context = toonflowPostMergeContext(task, publicKey);
  const proof = context && readSignedProof(envelope, publicKey);
  if (!proof) return null;
  const observed = await readToonflowMergedRevision(context.identity, context.branch, readGitHub, context.mergeSha);
  if (!observed) return null;
  const prior = task.result[TOONFLOW_POST_MERGE_RECEIPT];
  if (prior || task.result.coding_pathway_verification) {
    return isDeepStrictEqual(prior, envelope) && hasCompleteCodingPathwayEvidence(task) ? observed : null;
  }
  const patch = buildPostMergeFields(task, context, observed, envelope, proof);
  if (!patch) return null;
  const { rows: [saved] } = await pool.query(
    `UPDATE tasks SET result = result || $2::jsonb, updated_at = NOW()
     WHERE id = $1 AND status = 'in_progress' AND claimed_by = $3 AND executor_kind = 'external-worker'
       AND task_type = 'codex_dev' AND payload = $4::jsonb AND result = $5::jsonb RETURNING result`,
    [task.id, JSON.stringify(patch), task.claimed_by, JSON.stringify(task.payload), JSON.stringify(task.result)],
  );
  return saved && Object.entries(patch).every(([key, value]) => isDeepStrictEqual(saved.result?.[key], value)) ? observed : null;
}

export async function finishToonflowPostMerge({ pool, task, publicKey, readGitHub,
  afterCompletion = afterTerminalTransition }) {
  const context = toonflowPostMergeContext(task, publicKey);
  if (!context || codingPathwayCompletionError(task, 'completed')) return false;
  const envelope = task.result[TOONFLOW_POST_MERGE_RECEIPT];
  const proof = readSignedProof(envelope, publicKey);
  if (!proof) return false;
  const observed = await readToonflowMergedRevision(context.identity, context.branch, readGitHub,
    context.mergeSha, { includePull: true });
  if (!observed) return false;
  const expected = buildPostMergeFields(task, context, observed, envelope, proof);
  if (!expected || !isDeepStrictEqual(task.result.coding_pathway_verification, expected.coding_pathway_verification)) return false;

  const { pull } = observed;
  const mergedPr = await verifyTaskCompletionPr(task, {}, { readPr: async () => ({
    url: pull.html_url, state: 'MERGED', mergedAt: pull.merged_at, headRefOid: pull.head.sha,
    baseRefName: pull.base.ref, headRefName: pull.head.ref, isCrossRepository: pull.base.repo.id !== pull.head.repo.id,
  }) });
  if (!mergedPr || mergedPr.headSha !== context.identity.head) return false;
  const actor = 'brain-toonflow-post-merge';
  const terminal = { ...task.result.ship_terminal, pending_criteria: [] };
  const handoff = buildHandoff({ task_id: task.id, title: context.selection.intent, verdict: 'PASS',
    done: [`GitHub PR 已合并到 ${observed.merge_sha}，合并树 ${observed.merge_tree}`, ...context.selection.acceptance],
    artifacts: { pr_urls: [mergedPr.url], branch: context.branch },
  });
  const updated = await finalizeTask(pool, task.id, 'completed', {
    relay: false, onlyIfStatus: 'in_progress',
    codingMergeProof: { prUrl: mergedPr.url, headSha: mergedPr.headSha },
    set: { pr_url: mergedPr.url, pr_status: 'merged', pr_merged_at: mergedPr.mergedAt, completed_at: 'now' },
    mergeResult: { actor, merged: true, closed: false, pr_state: 'MERGED', pr_url: mergedPr.url,
      ship_terminal: terminal, handoff },
    where: {
      sql: `payload = $1::jsonb AND result = $2::jsonb AND claimed_by = $3
        AND executor_kind = 'external-worker' AND task_type = 'codex_dev'
        AND (payload->>'review_required' IS DISTINCT FROM 'true' OR review_status = 'approved')
        AND (pr_url IS NULL OR pr_url = $4)`,
      params: [JSON.stringify(task.payload), JSON.stringify(task.result), task.claimed_by, mergedPr.url],
    },
    returning: ['result'],
  });
  if (updated.rowCount !== 1 || updated.task?.status !== 'completed'
    || !isDeepStrictEqual(updated.task.result?.ship_terminal, terminal)
    || !isDeepStrictEqual(updated.task.result?.handoff, handoff)) return false;
  await afterCompletion(pool, task.id, 'completed', { sessionId: actor });
  return true;
}
