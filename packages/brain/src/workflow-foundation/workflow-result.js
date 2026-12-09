const fields = ['evidence', 'run_id', 'status', 'summary', 'task_id'];
const hasFields = (value, expected) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === expected.length && expected.every(field => Object.hasOwn(value, field));

function validDeliveries(deliveries, contract) {
  const keys = new Set(contract?.activities?.map(activity => activity.key));
  if (!Array.isArray(deliveries) || !deliveries.length || deliveries.length > keys.size) return false;
  return deliveries.every(delivery => hasFields(delivery, ['activity_key', 'outputs'])
    && keys.delete(delivery.activity_key)
    && delivery.outputs && Object.getPrototypeOf(delivery.outputs) === Object.prototype
    && Object.keys(delivery.outputs).length > 0);
}

export function validWorkflowResult(receipt, {task_id, run_id, contract}) {
  const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
  const includesDeliveries = Object.hasOwn(receipt ?? {}, 'deliveries');
  return (includesDeliveries
    ? hasFields(receipt, [...fields, 'deliveries']) && validDeliveries(receipt.deliveries, contract)
    : hasFields(receipt, fields))
    && receipt.task_id === task_id && receipt.run_id === run_id
    && ['completed', 'failed', 'needs_review'].includes(receipt.status)
    && text(receipt.summary, 2000)
    && Array.isArray(receipt.evidence) && receipt.evidence.length <= 24
    && (receipt.status !== 'completed' || receipt.evidence.length > 0)
    && receipt.evidence.every(item => item && Object.keys(item).join(',') === 'ref' && text(item.ref, 500));
}
