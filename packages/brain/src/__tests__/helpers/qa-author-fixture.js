import { randomUUID } from 'node:crypto';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';

export function boundAuthor() {
  const id = randomUUID(), criteria = ['独立验证受控行为'];
  const base = 'a'.repeat(40), head = 'b'.repeat(40), repo = 'perfectuser21/cecelia', pr = 12;
  const parent = { id, status: 'in_progress', claimed_by: 'fixture-owner', task_type: 'dev', executor_kind: 'headed-session',
    payload: { repo: 'cecelia', work_kind: 'coding_mutation', headed_manual: 'true', routing_receipt_id: randomUUID(),
      base_sha: base, branch: 'cp-qa-liveness-fixture' },
    result: { coding_pathway_selection: { acceptance: criteria }, ship_candidate: { task_id: id, repo, pr_number: pr,
      pr_url: `https://github.com/${repo}/pull/${pr}`, head_sha: head, pr_state: 'OPEN', merged: false, actor: 'fixture-owner' },
      coding_pathway_qa_failure: { code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING', exit_code: 78, repo, pr, base, head,
        development_run_id: null, run_id: randomUUID(), criteria_sha256: author.criteriaDigest(criteria) } } };
  const binding = author.authorBinding(parent);
  const receiptId = randomUUID();
  const child = { id: binding.author_task_id, parent_task_id: id, status: 'in_progress', claimed_by: author.OWNER,
    claimed_at: new Date(Date.now() - 360000).toISOString(), started_at: new Date(Date.now() - 360000).toISOString(),
    task_type: 'codex_test_gen', executor_kind: 'external-worker', task_version: '42', error_message: null,
    payload: { registered_qa_author: binding, routing_receipt_id: receiptId } };
  const receipt = { id: receiptId, task_id: child.id, source: 'child', source_id: `poteto-qa-case-author:${child.id}`,
    work_kind: 'coding_review', pipeline: 'code_review', canonical_task_type: 'codex_test_gen', router_version: 'work-router-v1',
    evidence: { owner: author.OWNER, parent_task_id: id, author_task_id: child.id, parent_routing_receipt_id: parent.payload.routing_receipt_id,
      development_run_id: binding.development_run_id, repo: binding.repo, pr: binding.pr, base: binding.base, head: binding.head, criteria_sha256: binding.criteria_sha256 } };
  return { parent, child, receipt };
}
