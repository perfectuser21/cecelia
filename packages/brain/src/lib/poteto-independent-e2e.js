import { createPublicKey, verify } from 'node:crypto';

import { casePin } from '../../scripts/fleet-worker/poteto-qa-cases.mjs';
import { isReleaseStoragePull, matchesReleaseStorageCandidate } from './toonflow-release-storage-admission.js';
import { readCanvasStoragePolicy, RELEASE_STORAGE_SCOPE } from './canvas-storage-policy.js';

const storageCriterion = '独立验收：导入候选镜像前验证双站备份容量，按不可变摘要保护裁剪镜像，并在远端归档完整读回后回收旧镜像。';
const digest = /^[a-f0-9]{64}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const encoding = /^[A-Za-z0-9_-]+$/;
const text = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => typeof value === 'string' && digest.test(value);
const caseId = /^[a-z][a-z0-9-]{0,63}$/;
const caseBinding = value => (value?.case_id === null || caseId.test(value?.case_id ?? ''))
  && value?.case_pin?.kind === 'sha256' && hash(value.case_pin.value);
const run = value => typeof value === 'string' && runId.test(value);
const output = value => text(value?.observation) && hash(value.sha256);
const nativeRun = value => run(value?.thread_id) && hash(value.events_sha256)
  && ['PASS', 'PASS+NOTES', 'FAIL'].includes(value.verdict);

export function readIndependentE2E(task, identity, publicKey, stagePending = []) {
  const { coding_pathway_selection: selection, independent_e2e: envelope } = task.result;
  if (!publicKey || identity.base === identity.head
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

  const developmentRun = task.payload?.current_run_id ?? null;
  const developmentActor = task.result.ship_candidate.actor;
  if (proof?.schema_version !== 'poteto-independent-e2e/v1' || proof.task_id !== task.id
    || proof.repo !== identity.repo || proof.pr !== identity.pr || proof.base !== identity.base || proof.head !== identity.head
    || proof.development_run_id !== developmentRun || (developmentRun !== null && !run(developmentRun))
    || (developmentRun === null && task.payload?.mode === 'headless') || proof.development_actor !== developmentActor
    || !run(proof.qa_run_id) || proof.qa_run_id === proof.development_run_id
    || !text(proof.qa_actor) || proof.qa_actor.trim() !== proof.qa_actor || proof.qa_actor === developmentActor.trim()
    || proof.playbook !== selection.playbook || proof.source_revision !== selection.source_revision
    || !['PASS', 'PASS+NOTES'].includes(proof.verdict) || (proof.verdict === 'PASS+NOTES' && !text(proof.notes))
    || !nativeRun(proof.codex?.base) || !nativeRun(proof.codex?.head)
    || proof.codex.base.thread_id === proof.codex.head.thread_id || proof.codex.head.verdict !== proof.verdict
    || !Array.isArray(proof.evidence) || proof.evidence.length !== selection.acceptance.length) return null;

  const pending = [];
  for (const [index, item] of proof.evidence.entries()) {
    if (item?.criterion !== selection.acceptance[index]) return null;
    if (item.pending === 'after_merge' && stagePending.includes(item.criterion)) pending.push(item.criterion);
    else if (item.pending !== undefined || !hash(item.input_sha256) || !output(item.base) || !output(item.head)) return null;
    else {
      const legacyCases = item.base.case_id === undefined && item.base.case_pin === undefined
        && item.head.case_id === undefined && item.head.case_pin === undefined;
      if (!legacyCases && (!caseBinding(item.base) || !caseBinding(item.head)
        || item.base.case_id !== item.head.case_id
        || item.base.case_pin.kind !== item.head.case_pin.kind
        || item.base.case_pin.value !== item.head.case_pin.value)) return null;
    }
  }
  if (pending.length === proof.evidence.length) return null;
  if (isReleaseStoragePull(identity)) {
    if (!matchesReleaseStorageCandidate({ ...identity, url: task.result.ship_candidate.pr_url }, task.payload?.branch)) return null;
    const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
    const [{ caseId, witnessPath }] = policy.profile.cases;
    const pin = casePin({ id: caseId, argv: ['python3', '-I', '-B', '/poteto-qa-case'], fixture_sha256: policy.witness.blobs[witnessPath].sha256 });
    const witnessed = proof.evidence.find(item => item.criterion === storageCriterion);
    if (!witnessed || witnessed.base?.observation !== 'exit=1' || witnessed.head?.observation !== 'exit=0'
      || witnessed.head.case_id !== caseId || witnessed.head.case_pin?.value !== pin) return null;
  }

  return { qa_run_id: proof.qa_run_id, qa_actor: proof.qa_actor, verdict: proof.verdict,
    base: proof.base, head: proof.head, pending_criteria: pending };
}
