import { createPublicKey, verify } from 'node:crypto';
import { hasCompleteCodingPathwayEvidence } from './coding-pathway-completion.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ENCODING = /^[A-Za-z0-9_-]+$/;
const CASE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const text = value => typeof value === 'string' && value.trim().length > 0;

export function readSignedPostMergeProof(envelope, publicKey) {
  if (typeof envelope?.body !== 'string' || envelope.body.length > 65536 || !ENCODING.test(envelope.body)
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86 || !ENCODING.test(envelope.signature)) return null;
  try {
    const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
    const bytes = Buffer.from(envelope.body, 'base64url');
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, Buffer.from(envelope.signature, 'base64url'))) return null;
    return JSON.parse(bytes.toString('utf8'));
  } catch { return null; }
}

function checkPostMergeProof(proof, expected, context, schema) {
  const { binding, pending, preRun } = context;
  return proof?.schema_version === schema && Object.entries(binding).every(([key, value]) => proof[key] === value)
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

export function buildPostMergeEvidence(task, context, merged, envelope, proof, { schema, receiptKey }) {
  if (!checkPostMergeProof(proof, merged, context, schema)) return null;
  const refs = proof.evidence.map(({ criterion, sha256 }, index) => ({ criterion, sha256,
    ref: `urn:cecelia:poteto-post-merge:${task.id}:${merged.merge_sha}:${index + 1}` }));
  const evidence = new Map([...context.stage.evidence, ...refs].map(item => [item.criterion, item]));
  const { actor, pr_url, head_sha, task_id, playbook, source_revision } = context.stage;
  const next = {
    [receiptKey]: envelope,
    ship_candidate: { ...context.candidate, evidence: [...context.candidate.evidence,
      ...refs.map(({ ref, sha256 }) => ({ path: ref, sha256 }))] },
    coding_pathway_verification: { actor, pr_url, head_sha, task_id, playbook, source_revision,
      verdict: 'pass', evidence: context.selection.acceptance.map(criterion => evidence.get(criterion)) },
  };
  return hasCompleteCodingPathwayEvidence({ ...task, result: { ...task.result, ...next } }) ? next : null;
}
