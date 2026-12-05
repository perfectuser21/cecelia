import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { codingPathwayCandidateVerification, TOONFLOW_QA_SEAL } from './coding-pathway-completion.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = input => createHash('sha256').update(input).digest('hex');
export const TOONFLOW_POST_MERGE_SCHEMA = 'poteto-toonflow-post-merge/v1';

export function toonflowPostMergeContext(task, publicKey, { requireTerminal = true } = {}) {
  const { id, result, payload } = task ?? {};
  const candidate = result?.ship_candidate;
  const selection = result?.coding_pathway_selection;
  const terminal = result?.ship_terminal;
  const pre = result?.independent_e2e;
  if (task?.status !== 'in_progress' || task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker'
    || payload?.work_kind !== 'coding_mutation' || !matchesToonflowCodingPayload(payload)
    || !UUID.test(id ?? '') || !UUID.test(payload.current_run_id ?? '') || !text(task.claimed_by)
    || candidate?.actor !== task.claimed_by || !Number.isSafeInteger(candidate?.pr_number) || candidate.pr_number < 1
    || !SHA.test(candidate.head_sha ?? '') || candidate.head_sha === payload.base_sha) return null;

  const identity = { repo: TOONFLOW.repo, pr: candidate.pr_number, base: payload.base_sha, head: candidate.head_sha };
  const url = `https://github.com/${identity.repo}/pull/${identity.pr}`;
  const frozen = { ...task, result: { ...result, coding_pathway_verification: undefined } };
  const stage = codingPathwayCandidateVerification(frozen);
  if (!stage || candidate.schema_version !== 1 || candidate.repo !== identity.repo || candidate.pr_url !== url
    || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || !isDeepStrictEqual(result[TOONFLOW_QA_SEAL], { task_id: id, repo: identity.repo, pr_url: url,
      base: identity.base, head: identity.head, run_id: payload.current_run_id, signature: pre?.signature })) return null;

  const pending = stage.pending_criteria;
  if (!pending?.length || (requireTerminal && !terminal)) return null;
  if (terminal && (terminal.schema_version !== 1 || terminal.task_id !== id || terminal.repo !== identity.repo
    || terminal.pr_number !== identity.pr || terminal.pr_url !== url || terminal.head_sha !== identity.head
    || terminal.actor !== candidate.actor || terminal.pr_state !== 'MERGED' || !SHA.test(terminal.merge_sha ?? '')
    || !isDeepStrictEqual(terminal.pending_criteria, pending))) return null;
  const approved = readIndependentE2E(frozen, identity, publicKey, pending);
  if (approved?.verdict !== 'PASS' || !isDeepStrictEqual(approved.pending_criteria, pending)) return null;
  return { identity, branch: payload.branch, mergeSha: terminal?.merge_sha, pending, stage, selection, candidate,
    preRun: approved.qa_run_id, binding: { task_id: id, ...identity, development_run_id: payload.current_run_id,
      development_actor: candidate.actor, playbook: selection.playbook, source_revision: selection.source_revision,
      pre_merge_signature_sha256: hash(pre.signature) } };
}
