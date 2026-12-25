import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { preservesShippingEvidence, shippingTerminalIdentityMatches } from './shipping-evidence.js';

function invalid() {
  const code = 'VERIFIED_MERGE_EVIDENCE_INVALID';
  throw Object.assign(Error(code), { code });
}

export function releaseArtifact(task, deployment) {
  const { brain_sha, deployment_id } = deployment ?? {};
  if (!/^[a-f0-9]{40}$/.test(brain_sha) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(deployment_id)
    || !isDeepStrictEqual(deployment, { brain_sha, deployment_id })) invalid();
  const { ship_candidate: candidate, ship_terminal: terminal } = task.result;
  const data = JSON.stringify([task.id, candidate.head_sha, terminal.merge_sha, brain_sha, deployment_id]);
  const sha256 = createHash('sha256').update(data).digest('hex');
  return { path: join(dirname(candidate.evidence[0].path), sha256 + '.json'), sha256,
    command: 'GET /api/brain/deploy/status', result: 'success' };
}

export function proposeDirectRecovery(task, grant, history) {
  const { ship_candidate: candidate, ship_terminal: terminal, coding_pathway_selection: selection } = task.result;
  const { direct } = grant;
  if (task.status !== 'queued' || task.claimed_by != null || task.claimed_at != null
    || task.project_id !== direct.project_id || candidate.head_sha !== direct.head_sha
    || candidate.pr_number !== direct.pr_number || terminal?.merge_sha !== direct.merge_sha
    || !shippingTerminalIdentityMatches(task.result, terminal)
    || !isDeepStrictEqual(terminal.pending_criteria, [selection.acceptance.at(-1)])
    || Object.hasOwn(task.payload, 'director_request') || Object.hasOwn(task.payload, 'director_read_policy')
    || task.result.director_delivery || task.result.handoff || task.result.verified_merge_reconciliation) invalid();
  const criterion = terminal.pending_criteria[0];
  const artifact = releaseArtifact(task, history.deployment);
  const linked = { ...candidate, evidence: [...candidate.evidence, artifact],
    dod_evidence: { ...candidate.dod_evidence, [criterion]: artifact.sha256 } };
  if (!preservesShippingEvidence(task.result, linked)) invalid();
  return { ...task, status: 'completed', result: { ...task.result, ship_candidate: linked,
    ship_terminal: { ...terminal, pending_criteria: [] } } };
}

export function originalDirectResult(task, history) {
  const { ship_candidate: candidate, verified_merge_reconciliation: receipt } = task.result;
  const { previous_terminal: terminal } = receipt;
  const { [terminal.pending_criteria[0]]: digest, ...dod_evidence } = candidate.dod_evidence;
  const artifact = releaseArtifact(task, history.deployment);
  if (artifact.sha256 !== digest || !isDeepStrictEqual(artifact, candidate.evidence.at(-1))
    || !isDeepStrictEqual(task.result.ship_terminal, { ...terminal, pending_criteria: [] })) invalid();
  return { ...task.result, ship_terminal: terminal,
    ship_candidate: { ...candidate, evidence: candidate.evidence.slice(0, -1), dod_evidence } };
}
