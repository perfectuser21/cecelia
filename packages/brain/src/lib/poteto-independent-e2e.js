import { createPublicKey, verify } from 'node:crypto';

const digest = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const encoding = /^[A-Za-z0-9_-]+$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => typeof value === 'string' && digest.test(value);
const run = value => typeof value === 'string' && runId.test(value);
const output = value => text(value?.observation) && hash(value.sha256);

export function readIndependentE2E(task, identity, publicKey) {
  const { coding_pathway_selection: selection, independent_e2e: envelope } = task.result;
  if (!publicKey || identity.base !== task.payload?.base_sha || identity.base === identity.head
    || typeof envelope?.body !== 'string' || envelope.body.length > 65536 || !encoding.test(envelope.body)
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86 || !encoding.test(envelope.signature)) return null;

  let proof;
  try {
    const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
    const body = Buffer.from(envelope.body, 'base64url');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, body, key, Buffer.from(envelope.signature, 'base64url'))) return null;
    proof = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }

  if (proof?.schema_version !== 'poteto-independent-e2e/v1' || proof.task_id !== task.id
    || proof.repo !== identity.repo || proof.pr !== identity.pr || proof.base !== identity.base || proof.head !== identity.head
    || !run(proof.development_run_id) || proof.development_run_id !== task.payload.current_run_id
    || !run(proof.qa_run_id) || proof.qa_run_id === proof.development_run_id
    || !text(proof.qa_actor) || proof.qa_actor === task.result.ship_candidate.actor
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || !['PASS', 'PASS+NOTES'].includes(proof.verdict) || (proof.verdict === 'PASS+NOTES' && !text(proof.notes))
    || !Array.isArray(proof.evidence) || proof.evidence.length !== selection.acceptance.length
    || !proof.evidence.every((item, index) => item?.criterion === selection.acceptance[index]
      && hash(item.input_sha256) && output(item.base) && output(item.head))) return null;

  return { qa_run_id: proof.qa_run_id, qa_actor: proof.qa_actor, verdict: proof.verdict, base: proof.base, head: proof.head };
}
