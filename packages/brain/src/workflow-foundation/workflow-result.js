export function validWorkflowResult(receipt, {task_id, run_id}) {
  const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
  return Object.keys(receipt ?? {}).sort().join(',') === 'evidence,run_id,status,summary,task_id'
    && receipt.task_id === task_id && receipt.run_id === run_id
    && ['completed', 'failed', 'needs_review'].includes(receipt.status)
    && text(receipt.summary, 2000)
    && Array.isArray(receipt.evidence) && receipt.evidence.length <= 24
    && (receipt.status !== 'completed' || receipt.evidence.length > 0)
    && receipt.evidence.every(item => item && Object.keys(item).join(',') === 'ref' && text(item.ref, 500));
}
