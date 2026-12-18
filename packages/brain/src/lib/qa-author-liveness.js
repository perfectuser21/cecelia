import author from '../../scripts/fleet-worker/qa-author-contract.cjs';

export async function hasBoundQaAuthor(pool, task) {
  if (task.task_type !== 'codex_test_gen' || task.executor_kind !== 'external-worker'
      || task.claimed_by !== author.OWNER || !task.payload?.registered_qa_author) return false;
  const { rows: [row] } = await pool.query(`
    SELECT jsonb_build_object('id',c.id,'parent_task_id',c.parent_task_id,'task_type',c.task_type,
      'executor_kind',c.executor_kind,'claimed_by',c.claimed_by,'payload',c.payload) AS child,
      jsonb_build_object('id',p.id,'status',p.status,'claimed_by',p.claimed_by,'task_type',p.task_type,
        'executor_kind',p.executor_kind,'payload',p.payload,'result',jsonb_build_object(
          'ship_candidate',p.result->'ship_candidate','coding_pathway_qa_failure',p.result->'coding_pathway_qa_failure',
          'coding_pathway_selection',p.result->'coding_pathway_selection')) AS parent,
      jsonb_build_object('id',r.id,'task_id',r.task_id,'source',r.source,'source_id',r.source_id,
        'work_kind',r.work_kind,'pipeline',r.pipeline,'canonical_task_type',r.canonical_task_type,
        'router_version',r.router_version,'evidence',r.evidence) AS receipt
    FROM tasks c JOIN tasks p ON p.id=c.parent_task_id
      JOIN work_routing_receipts r ON r.task_id=c.id AND r.id::text=c.payload->>'routing_receipt_id'
    WHERE c.id=$1 AND c.status='in_progress' AND c.xmin::text=$2
      AND NOT EXISTS (SELECT 1 FROM work_routing_receipts next WHERE next.supersedes_receipt_id=r.id)
  `, [task.id, task.task_version]);
  if (!row) return false;
  const binding = author.authorBinding(row.parent);
  if (!binding || !author.matchesChild(row.child, binding)) return false;
  const { receipt } = row;
  const evidence = receipt?.evidence;
  return receipt.id === row.child.payload.routing_receipt_id && receipt.task_id === row.child.id
    && receipt.source === 'child' && receipt.source_id === `poteto-qa-case-author:${row.child.id}`
    && receipt.router_version === 'work-router-v1' && receipt.work_kind === 'coding_review' && receipt.pipeline === 'code_review'
    && receipt.canonical_task_type === 'codex_test_gen'
    && evidence?.owner === author.OWNER && evidence.parent_task_id === binding.task_id
    && evidence.author_task_id === binding.author_task_id
    && evidence.parent_routing_receipt_id === row.parent.payload.routing_receipt_id
    && evidence.development_run_id === binding.development_run_id && evidence.repo === binding.repo
    && evidence.pr === binding.pr && evidence.base === binding.base && evidence.head === binding.head
    && evidence.criteria_sha256 === binding.criteria_sha256;
}
