import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { CANVAS_SOURCE_VERSIONS, canvasSourceFailure } from './canvas-batch-source-policy.js';
import { CANVAS_STORAGE_SCOPE_NAMES, RELEASE_STORAGE_SCOPE, canvasStorageProfile } from './canvas-storage-policy.js';
import {
  TOONFLOW_BOOTSTRAP_CONFIG_PATHS, TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS,
} from './toonflow-coding-bootstrap.js';
import { isReleaseStoragePull, matchesReleaseStorageCandidate, verifyReleaseStorageAdmission } from './toonflow-release-storage-admission.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { codingPathwayCandidateVerification } from './coding-pathway-completion.js';
import { CODING_MUTATION_TASK_TYPES } from './task-type-registry.js';

const { codingBaseBranch } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;

// 与统一开发技能读取的 P-Stack 源版本一致。
const POTETO_UPSTREAM_REVISION = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';

export async function findCodingMergeCandidates(pool, identity, verifyBase, { lock = false } = {}) {
  const { rows } = await pool.query(
    `SELECT id, status, claimed_by, task_type, executor_kind, description, payload, result
     FROM tasks
     WHERE status = 'in_progress' AND (
       result #>> '{ship_candidate,pr_url}' = $1
       OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,head_sha}' = $3)
       ${verifyBase ? "OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,pr_number}' = $4)" : ''}
     )
     LIMIT 2${lock ? ' FOR UPDATE NOWAIT' : ''}`,
    [identity.url, identity.repo, identity.head, ...(verifyBase ? [String(identity.pr)] : [])],
  );
  return rows;
}

export function verifyCodingMergeCandidate(task, identity) {
  if (task?.status !== 'in_progress'
    || (!CODING_MUTATION_TASK_TYPES.includes(task.task_type) && task.payload?.work_kind !== 'coding_mutation')) return null;
  const { ship_candidate: candidate } = task.result ?? {};
  if (candidate?.schema_version !== 1 || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || candidate.repo !== identity.repo || candidate.pr_number !== identity.pr
    || candidate.pr_url !== identity.url || candidate.head_sha !== identity.head) return null;
  const proof = codingPathwayCandidateVerification(task);
  if (proof?.source_revision !== POTETO_UPSTREAM_REVISION) return null;
  return { verdict: 'pass', task_id: task.id, repo: identity.repo, pr: identity.pr, head: identity.head,
    playbook: proof.playbook, source_revision: proof.source_revision,
    ...(proof.verdict === 'recorded' ? { stage: proof.stage, pending_criteria: proof.pending_criteria } : {}),
  };
}

export async function verifyGitHubCandidate({ repo, pr, head, url }, base, expectedBranch) {
  const baseBranch = codingBaseBranch(repo);
  if (!baseBranch || !Number.isSafeInteger(pr) || pr <= 0
    || typeof head !== 'string' || !SHA.test(head) || typeof base !== 'string' || !SHA.test(base)) return false;
  const token = await resolveGitHubToken();
  const signal = AbortSignal.timeout(10_000);
  const read = async target => {
    const response = await fetch(target, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      signal,
    });
    if (!response.ok) throw new Error('GitHub candidate unavailable');
    return response.json();
  };
  const pullUrl = new URL('https://api.github.com');
  pullUrl.pathname = `/repos/${repo}/pulls/${encodeURIComponent(String(pr))}`;
  const pull = await read(pullUrl);
  const samePull = pull?.number === pr && pull.html_url === url && pull.state === 'open'
    && pull.draft === false && pull.merged === false && pull.head?.repo?.full_name === repo
    && pull.head.sha === head && (!expectedBranch || pull.head.ref === expectedBranch)
    && pull.base?.repo?.full_name === repo && pull.base.repo.default_branch === baseBranch
    && pull.base.ref === baseBranch && pull.base.sha === base;
  if (!samePull) return false;
  const branchUrl = new URL('https://api.github.com');
  branchUrl.pathname = `/repos/${repo}/git/ref/heads/${baseBranch}`;
  const branch = await read(branchUrl);
  return branch?.ref === `refs/heads/${baseBranch}` && branch.object?.type === 'commit' && branch.object.sha === base;
}

const protectedToonflowPaths = new Set([
  ...TOONFLOW_BOOTSTRAP_CONFIG_PATHS,
  ...TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS,
  ...CANVAS_SOURCE_VERSIONS.flatMap(version => Object.keys(version.policy.blobs)),
  ...CANVAS_STORAGE_SCOPE_NAMES.filter(scope => scope !== RELEASE_STORAGE_SCOPE)
    .flatMap(scope => canvasStorageProfile(scope).candidatePaths),
]);

export async function assertToonflowOrdinaryPaths(head, base, admission) {
  const paths = await readCanvasDiffPaths(head, {}, { identity: { repo: managedRepositories.TOONFLOW.repo, revision: base } });
  if (isReleaseStoragePull(admission?.candidate)) {
    if (!matchesReleaseStorageCandidate(admission.candidate, admission.branch)) {
      throw canvasSourceFailure('TOONFLOW_CODING_PROTECTED_PATH');
    }
    return verifyReleaseStorageAdmission(admission.db, admission.candidate, paths);
  }
  if (paths.some(path => protectedToonflowPaths.has(path) || path.startsWith('.github/'))) {
    throw canvasSourceFailure('TOONFLOW_CODING_PROTECTED_PATH');
  }
}
