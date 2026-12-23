import { isDeepStrictEqual } from 'node:util';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { codingPathwayCandidateVerification, hasCompleteCodingPathwayEvidence, hasEarlierCodingPathwayVerification, readShippingEvidence } from './coding-pathway-completion.js';
import { preservesShippingEvidence, usesShippingEvidence } from './shipping-evidence.js';
import { CANVAS_SOURCE, canvasSourceFailure } from './canvas-batch-source-policy.js';

const repo = CANVAS_SOURCE.source_repo;
const registry = CANVAS_SOURCE.scope_key;
const baseRef = 'refs/heads/master';
export const TOONFLOW_BOOTSTRAP_CONFIG_PATHS = Object.freeze([
  '.claude/skills/.skills-source.json',
  '.gitignore',
  'AGENTS.md',
  'scripts/ensureCodingSkillsSource.sh',
  'scripts/skillsSource.py',
]);
export const TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS = Object.freeze([
  '.claude/skills/skillsSource.json',
  '.gitignore',
  'AGENTS.md',
  'scripts/ensureCodingSkillsSource.sh',
  'scripts/skillsSource.ts',
]);
const bootstrapProfiles = new Map([
  ['toonflow_coding_bootstrap', { version: 'toonflow-coding-bootstrap/v1', paths: TOONFLOW_BOOTSTRAP_CONFIG_PATHS }],
  ['toonflow_coding_bootstrap_v2', { version: 'toonflow-coding-bootstrap/v2', paths: TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS }],
]);
const sha = /^[a-f0-9]{40}$/;
const physicalHints = new Set([repo, `https://github.com/${repo}`, `https://github.com/${repo}.git`, `git@github.com:${repo}.git`]);

const resolveGitHubToken = async () => (await import('../github-credentials.js')).resolveGitHubToken();

function reject(reason = 'canvas_source_route_mismatch', status = 409) {
  throw canvasSourceFailure(reason, status);
}

export function hasToonflowBootstrapScope(mapScope) {
  return Array.isArray(mapScope) && mapScope.some(scope => bootstrapProfiles.has(scope));
}

function bootstrapProfile(mapScope) {
  return Array.isArray(mapScope) && mapScope.length === 1 ? bootstrapProfiles.get(mapScope[0]) : undefined;
}

function matchesBootstrapEvidence(evidence, profile) {
  return profile && evidence?.toonflow_coding_bootstrap === profile.version && typeof evidence.base_sha === 'string'
    && sha.test(evidence.base_sha)
    && evidence.base_ref === baseRef && isCanonicalTaskBranch(evidence.branch)
    && isDeepStrictEqual(evidence.config_paths, profile.paths);
}

export class ToonflowBootstrapMasterError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export async function readToonflowMaster(fetchFn = globalThis.fetch, token = resolveGitHubToken) {
  const url = new URL('https://api.github.com');
  url.pathname = `/repos/${repo}/git/ref/heads/master`;
  try {
    const response = await fetchFn(url, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${await token()}` },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('GitHub master unavailable');
    const ref = await response.json();
    if (ref?.ref !== baseRef || ref.object?.type !== 'commit'
      || typeof ref.object.sha !== 'string' || !sha.test(ref.object.sha)) throw Error('GitHub master invalid');
    return ref.object.sha;
  } catch {
    throw new ToonflowBootstrapMasterError('toonflow_bootstrap_master_unavailable', 503);
  }
}

export async function resolveToonflowBootstrapBase(request, decision, persisted) {
  const profile = bootstrapProfile(decision.map_scope);
  if (!physicalHints.has(request.repo_hint) || decision.repo !== registry
    || decision.pipeline !== 'headed_development' || decision.canonical_task_type !== 'dev'
    || decision.work_kind !== 'coding_mutation' || decision.change_kind !== 'capability_change'
    || ![true, 'true'].includes(request.metadata?.headed_manual)
    || !profile || !isDeepStrictEqual(request.map_scope_hint, decision.map_scope)
    || !(request.metadata?.base_ref == null || request.metadata.base_ref === baseRef)
    || (persisted && !matchesBootstrapEvidence(persisted.evidence, profile))) reject();

  // The stored receipt is authoritative on replay, even if master moved or GitHub is unavailable.
  const revision = persisted ? persisted.evidence.base_sha : await readToonflowMaster();
  if (request.base_sha != null && request.base_sha !== revision) {
    throw new ToonflowBootstrapMasterError('toonflow_bootstrap_master_stale', 409);
  }
  return revision;
}

export function toonflowBootstrapRoutingEvidence(request, decision) {
  const profile = bootstrapProfile(decision.map_scope);
  if (!profile || request.base_sha !== decision.evidence.base_sha || request.branch !== decision.evidence.branch
    || !isCanonicalTaskBranch(decision.evidence.branch)) reject();
  return {
    ...decision,
    // Engineering configuration is verified against the actual Git diff at candidate intake.
    impact_contract_required: false,
    evidence: {
      ...decision.evidence, base_ref: baseRef, toonflow_coding_bootstrap: profile.version, config_paths: profile.paths,
    },
  };
}

export function assertToonflowBootstrapRoute(route) {
  if (!route || route.repo !== registry || route.payload_repo !== registry
    || route.payload_base_sha !== route.evidence?.base_sha || route.payload_receipt_id !== route.receipt_id
    || route.payload_branch !== route.evidence?.branch
    || route.pipeline !== 'headed_development' || route.impact_contract_required !== false
    || !matchesBootstrapEvidence(route.evidence, bootstrapProfile(route.map_scope))) reject();
}

// Shipping 在合并前登记候选，合并后只给同一候选补齐 DoD 的证明。
function assertBootstrapProofAppend(task, candidate, patch) {
  const saved = task.result;
  const previous = saved?.ship_candidate;
  if (!previous || !isDeepStrictEqual(patch?.ship_candidate, candidate)
    || !Array.isArray(previous.evidence) || !Array.isArray(candidate.evidence)
    || !isDeepStrictEqual(candidate.evidence.slice(0, previous.evidence.length), previous.evidence)) reject();

  if (usesShippingEvidence(saved)) {
    if (Object.keys(patch).length !== 1
      || !isDeepStrictEqual({ ...candidate, evidence: previous.evidence, dod_evidence: previous.dod_evidence }, previous)
      || !readShippingEvidence(task) || !preservesShippingEvidence(saved, candidate)) reject();
    const verified = readShippingEvidence({ ...task, result: { ...saved, ...patch } });
    if (!verified || verified.pending_criteria.length
      || candidate.evidence.some(item => item.base_sha !== undefined && item.base_sha !== task.payload.base_sha)) reject();
    return;
  }

  const proof = patch.coding_pathway_verification;
  if (!proof || Object.keys(patch).length !== 2
    || !isDeepStrictEqual({ ...candidate, evidence: previous.evidence }, previous)) reject();
  const staged = codingPathwayCandidateVerification({ ...task, result: { ...saved, coding_pathway_verification: undefined } });
  if (!staged || !hasCompleteCodingPathwayEvidence({ ...task, result: { ...saved, ...patch } })
    || !staged.evidence.every(item => proof.evidence.some(binding => isDeepStrictEqual(binding, item)))) reject();
  if (saved.coding_pathway_verification != null && !hasEarlierCodingPathwayVerification(task, candidate)
    && (!isDeepStrictEqual(proof, saved.coding_pathway_verification)
    || !isDeepStrictEqual(candidate, previous))) reject();
}

export async function assertToonflowBootstrapCandidate(task, route, candidate, {
  fetchFn = globalThis.fetch,
  resolveToken = resolveGitHubToken,
  verificationPatch,
} = {}) {
  assertToonflowBootstrapRoute(route);
  const revision = route.evidence.base_sha;
  const { pr_number: pr, head_sha: head } = candidate ?? {};
  if (!Number.isSafeInteger(pr) || pr <= 0 || typeof head !== 'string' || !sha.test(head) || head === revision
    || task.task_type !== 'dev' || task.executor_kind !== 'headed-session' || task.status !== 'in_progress'
    || !task.claimed_by || candidate.actor !== task.claimed_by || candidate.task_id !== task.id
    || candidate.repo !== repo || candidate.pr_url !== `https://github.com/${repo}/pull/${pr}`
    || candidate.pr_state !== 'OPEN' || candidate.merged !== false || candidate.stage !== 'candidate') reject();

  let token;
  async function readGitHub(suffix, perPage) {
    try {
      token ??= await resolveToken();
      const url = new URL('https://api.github.com');
      url.pathname = `/repos/${repo}${suffix}`;
      if (perPage) url.searchParams.set('per_page', String(perPage));
      const response = await fetchFn(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw Error('GitHub request failed');
      return await response.json();
    } catch {
      reject('canvas_diff_git_unavailable', 503);
    }
  }
  const pull = await readGitHub(`/pulls/${pr}`);
  if (pull?.number !== pr || pull.draft !== false
    || pull.base?.repo?.full_name !== repo || `refs/heads/${pull.base?.ref}` !== baseRef || pull.base.sha !== revision
    || pull.head?.repo?.full_name !== repo || pull.head.ref !== route.payload_branch || pull.head.sha !== head) reject();

  const targets = new Set([head]);
  if (pull.state === 'open' && pull.merged === false) {
    if (await readToonflowMaster(fetchFn, () => token) !== revision) {
      throw new ToonflowBootstrapMasterError('toonflow_bootstrap_master_stale', 409);
    }
  } else {
    const merge = pull.merge_commit_sha;
    if (pull.state !== 'closed' || pull.merged !== true || !Number.isFinite(Date.parse(pull.merged_at))
      || typeof merge !== 'string' || !sha.test(merge) || merge === revision
      || pull.base.repo.default_branch !== 'master' || !isDeepStrictEqual(task.payload?.map_scope, route.map_scope)) reject();
    assertBootstrapProofAppend(task, candidate, verificationPatch);
    const tip = await readToonflowMaster(fetchFn, () => token);
    if (tip !== merge) {
      const history = await readGitHub(`/compare/${merge}...${tip}`, 1);
      if (history?.status !== 'ahead' || !Number.isSafeInteger(history.ahead_by) || history.ahead_by < 1
        || history.behind_by !== 0 || history.base_commit?.sha !== merge || history.merge_base_commit?.sha !== merge) reject();
    }
    targets.add(merge);
  }

  for (const target of targets) {
    const paths = await readCanvasDiffPaths(target, { fetchFn, resolveToken: () => token }, { identity: { repo, revision } });
    if (paths.some(path => !route.evidence.config_paths.includes(path))) reject('canvas_diff_unverified');
  }
}
