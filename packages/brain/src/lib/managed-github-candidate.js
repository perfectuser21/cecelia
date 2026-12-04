import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { CANVAS_SOURCE_VERSIONS, canvasSourceFailure } from './canvas-batch-source-policy.js';
import { CANVAS_STORAGE_SCOPE_NAMES, canvasStorageProfile } from './canvas-storage-policy.js';
import {
  TOONFLOW_BOOTSTRAP_CONFIG_PATHS, TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS,
} from './toonflow-coding-bootstrap.js';
import { resolveGitHubToken } from '../github-credentials.js';

const { codingBaseBranch } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;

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
  ...CANVAS_STORAGE_SCOPE_NAMES.flatMap(scope => canvasStorageProfile(scope).candidatePaths),
]);

export async function assertToonflowOrdinaryPaths(head, base) {
  const paths = await readCanvasDiffPaths(head, {}, { identity: { repo: managedRepositories.TOONFLOW.repo, revision: base } });
  if (paths.some(path => protectedToonflowPaths.has(path) || path.startsWith('.github/'))) {
    throw canvasSourceFailure('TOONFLOW_CODING_PROTECTED_PATH');
  }
}
