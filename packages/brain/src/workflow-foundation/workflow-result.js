import {digest} from '../orchestrator/commander-decision.js';

export const SKILL_DELIVERIES_MODE='skill-deliveries-v1';
const verifierFields=['verifier_sha256','definition_sha256','result_sha256','evidence'];
const sha256=/^[a-f0-9]{64}$/;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const validEvidence = items => Array.isArray(items) && items.length <= 24 && items.every(item =>
  hasFields(item,['ref']) && text(item.ref,500));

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
  const includesDeliveries = Object.hasOwn(receipt ?? {}, 'deliveries');
  const valid=(includesDeliveries
    ? hasFields(receipt, [...fields, 'deliveries']) && (validDeliveries(receipt.deliveries, contract)
      || receipt.status !== 'completed' && Array.isArray(receipt.deliveries) && receipt.deliveries.length === 0)
    : hasFields(receipt, fields))
    && receipt.task_id === task_id && receipt.run_id === run_id
    && ['completed', 'failed', 'needs_review'].includes(receipt.status)
    && text(receipt.summary, 2000)
    && validEvidence(receipt.evidence)
    && (receipt.status !== 'completed' || receipt.evidence.length > 0);
  if(!valid)return false;
  try{digest(receipt);return true;}catch{return false;}
}


export function validNativeWorkflowVerification(proof,receipt,run,verifierSha) {
  return hasFields(proof,verifierFields) && sha256.test(verifierSha??'') && proof.verifier_sha256===verifierSha
    && sha256.test(run.definition_sha256??'') && proof.definition_sha256===run.definition_sha256
    && receipt?.status==='completed' && proof.result_sha256===digest(receipt)
    && validEvidence(proof.evidence) && proof.evidence.length>0;
}
