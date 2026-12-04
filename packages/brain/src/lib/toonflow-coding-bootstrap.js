import { isDeepStrictEqual } from 'node:util';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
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
const ciPaths = Object.freeze([
  '.github/workflows/toonflow-poteto-qa.yml',
  '.github/workflows/scripts/toonflow-poteto-qa.mjs',
  '.github/workflows/scripts/__tests__/toonflow-poteto-qa.test.mjs',
]);
const ciV2Paths = Object.freeze([
  '.github/workflows/toonflowPotetoQa.yml',
  '.github/workflows/scripts/toonflowPotetoQa.mjs',
]);
const bootstrapProfiles = new Map([
  ['toonflow_coding_bootstrap', { version: 'toonflow-coding-bootstrap/v1', paths: TOONFLOW_BOOTSTRAP_CONFIG_PATHS }],
  ['toonflow_coding_bootstrap_v2', { version: 'toonflow-coding-bootstrap/v2', paths: TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS }],
  ['toonflow_coding_ci_bootstrap', { version: 'toonflow-coding-ci-bootstrap/v1', paths: ciPaths }],
  ['toonflow_coding_ci_bootstrap_v2', { version: 'toonflow-coding-ci-bootstrap/v2', paths: ciV2Paths }],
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

export async function assertToonflowBootstrapCandidate(task, route, candidate, {
  fetchFn = globalThis.fetch,
  resolveToken = resolveGitHubToken,
} = {}) {
  assertToonflowBootstrapRoute(route);
  const revision = route.evidence.base_sha;
  const { pr_number: pr, head_sha: head } = candidate ?? {};
  if (!Number.isSafeInteger(pr) || pr <= 0 || typeof head !== 'string' || !sha.test(head) || head === revision
    || task.task_type !== 'dev' || task.executor_kind !== 'headed-session' || task.status !== 'in_progress'
    || !task.claimed_by || candidate.actor !== task.claimed_by || candidate.task_id !== task.id
    || candidate.repo !== repo || candidate.pr_url !== `https://github.com/${repo}/pull/${pr}`
    || candidate.pr_state !== 'OPEN' || candidate.merged !== false || candidate.stage !== 'candidate') reject();

  let pull, token;
  try {
    token = await resolveToken();
    const pullUrl = new URL('https://api.github.com');
    pullUrl.pathname = `/repos/${repo}/pulls/${encodeURIComponent(String(pr))}`;
    const response = await fetchFn(pullUrl, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('GitHub PR unavailable');
    pull = await response.json();
  } catch {
    reject('canvas_diff_git_unavailable', 503);
  }
  if (pull?.number !== pr || pull.state !== 'open' || pull.draft !== false || pull.merged !== false
    || pull.base?.repo?.full_name !== repo || `refs/heads/${pull.base?.ref}` !== baseRef || pull.base.sha !== revision
    || pull.head?.repo?.full_name !== repo || pull.head.ref !== route.payload_branch || pull.head.sha !== head) reject();

  if (await readToonflowMaster(fetchFn, () => token) !== revision) {
    throw new ToonflowBootstrapMasterError('toonflow_bootstrap_master_stale', 409);
  }
  const paths = await readCanvasDiffPaths(head, { fetchFn, resolveToken: async () => token }, { identity: { repo, revision } });
  const { paths: allowedPaths } = bootstrapProfile(route.map_scope);
  if (paths.some(path => !allowedPaths.includes(path))) reject('canvas_diff_unverified');
}
