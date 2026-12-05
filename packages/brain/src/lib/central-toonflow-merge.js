import { createHash } from 'node:crypto';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const { TOONFLOW } = managedRepositories;
const REPOSITORY = `repos/${TOONFLOW.repo}`;
const REPOSITORY_ID = 1454083484;
const MERGE_ACTOR = { id: 150162294, login: 'perfectuser21' };
const SHA = /^[a-f0-9]{40}$/;
const QA_CONTEXT = 'poteto/independent-e2e-v1';
const STATUS_PREFIX = 'P-Stack independent QA ';
const PAGE_SIZE = 100;

const isMergeActor = actor => actor?.id === MERGE_ACTOR.id && actor.login === MERGE_ACTOR.login;

function isOwnedStatus(status) {
  const runRoot = `https://github.com/${TOONFLOW.repo}/actions/runs/`;
  return status?.context === QA_CONTEXT && isMergeActor(status.creator) && status.state === 'success'
    && Number.isSafeInteger(status.id) && status.id > 0
    && typeof status.description === 'string' && status.description.startsWith(STATUS_PREFIX)
    && /^[a-f0-9]{64}$/.test(status.description.slice(STATUS_PREFIX.length))
    && typeof status.target_url === 'string' && status.target_url.startsWith(runRoot) && /^[1-9][0-9]*$/.test(status.target_url.slice(runRoot.length));
}

function statusMatches(status, expected) {
  return isOwnedStatus(status) && status.target_url === expected.target_url && status.description === expected.description;
}

async function latestQaStatus(readGitHub, head) {
  // GitHub returns newest first. An incomplete page without the context does not prove absence.
  const statuses = await readGitHub(`${REPOSITORY}/commits/${head}/statuses?per_page=${PAGE_SIZE}`);
  if (!Array.isArray(statuses)) throw new Error('Toonflow 签名状态无法读回');
  return statuses.find(status => typeof status?.context === 'string' && status.context.toLowerCase() === QA_CONTEXT) ?? (statuses.length < PAGE_SIZE ? null : undefined);
}

async function ensureQaStatus(readGitHub, head, existing, approved, native) {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([approved.signature, approved.qaRunId, native.id, native.run_attempt])).digest('hex');
  const expected = { context: QA_CONTEXT, state: 'success', target_url: native.html_url, description: STATUS_PREFIX + fingerprint };
  if (statusMatches(existing, expected)) return existing;
  if (existing !== null && !isOwnedStatus(existing)) return null;

  const created = await readGitHub(`${REPOSITORY}/statuses/${head}`, { method: 'POST', body: expected });
  const actual = await latestQaStatus(readGitHub, head);
  return statusMatches(actual, expected) && actual.id === created?.id ? actual : null;
}

function matchesPull(pull, candidate, branch) {
  const isExpectedRepo = repo => repo?.id === REPOSITORY_ID && repo.full_name === TOONFLOW.repo;
  return pull?.number === candidate.pr && pull.html_url === candidate.url
    && pull.draft === false && isExpectedRepo(pull.head?.repo) && isExpectedRepo(pull.base?.repo)
    && pull.head.ref === branch && pull.head.sha === candidate.head && pull.base.ref === TOONFLOW.branch
    && pull.base.repo.default_branch === TOONFLOW.branch;
}

async function readMergedPullCommit(readGitHub, pull, candidate, branch, mergeSha) {
  if (!matchesPull(pull, candidate, branch) || pull.state !== 'closed' || pull.merged !== true
    || pull.base.sha !== candidate.base || !Number.isFinite(Date.parse(pull.merged_at)) || !SHA.test(pull.merge_commit_sha ?? '')
    || (mergeSha && pull.merge_commit_sha !== mergeSha)) return false;
  const commit = await readGitHub(`${REPOSITORY}/git/commits/${pull.merge_commit_sha}`);
  return commit?.sha === pull.merge_commit_sha && commit.parents?.length === 1 && commit.parents[0]?.sha === candidate.base
    ? commit : null;
}

export async function readToonflowMergedRevision(identity, branch, readGitHub, mergeSha, { includePull = false } = {}) {
  const candidate = { ...identity, url: `https://github.com/${TOONFLOW.repo}/pull/${identity.pr}` };
  const pull = await readGitHub(`${REPOSITORY}/pulls/${identity.pr}`);
  const commit = await readMergedPullCommit(readGitHub, pull, candidate, branch, mergeSha);
  if (!SHA.test(commit?.tree?.sha ?? '')) return null;
  return { merge_sha: commit.sha, merge_tree: commit.tree.sha, ...(includePull && { pull }) };
}

export async function mergeProtectedToonflowCandidate(candidate, branch, readGitHub, { approved, verifyNative, nativeIsCurrent }) {
  const prPath = `${REPOSITORY}/pulls/${candidate.pr}`;
  const openCandidate = pull => matchesPull(pull, candidate, branch)
    && pull.state === 'open' && pull.merged === false && pull.base.sha === candidate.base;

  const observed = await readGitHub(prPath);
  if (observed?.state === 'closed') {
    return await readMergedPullCommit(readGitHub, observed, candidate, branch) ? 'observed' : 'held';
  }
  if (!openCandidate(observed)) return 'held';

  const [actor, protection, native] = await Promise.all([
    readGitHub('user'),
    readGitHub(`${REPOSITORY}/branches/${TOONFLOW.branch}/protection`),
    verifyNative(),
  ]);
  const checks = protection?.required_status_checks;
  if (!isMergeActor(actor) || protection?.enforce_admins?.enabled !== true
    || protection.required_conversation_resolution?.enabled !== true || !protection.required_pull_request_reviews
    || protection.allow_force_pushes?.enabled !== false || protection.allow_deletions?.enabled !== false
    || checks?.strict !== true || !Array.isArray(checks.checks)
    || !checks.checks.some(check => check?.context === 'Toonflow PR regression' && check.app_id === 15368)
    || !native) return 'held';

  const stillCurrent = async () => {
    const [current, master, nativeCurrent] = await Promise.all([
      readGitHub(prPath),
      readGitHub(`${REPOSITORY}/git/ref/heads/${TOONFLOW.branch}`),
      nativeIsCurrent(native),
    ]);
    return openCandidate(current) && master?.ref === TOONFLOW.baseRef && master.object?.type === 'commit'
      && master.object.sha === candidate.base && nativeCurrent;
  };
  const existing = await latestQaStatus(readGitHub, candidate.head);
  if (!await stillCurrent()) return 'held';
  const published = await ensureQaStatus(readGitHub, candidate.head, existing, approved, native);
  if (!published) return 'held';
  const [current, latestStatus] = await Promise.all([stillCurrent(), latestQaStatus(readGitHub, candidate.head)]);
  if (!current || !statusMatches(latestStatus, published) || latestStatus.id !== published.id) return 'held';

  // GitHub checks the requested HEAD atomically and enforces the ordinary branch rules.
  // The frozen base is read before the request and verified on the resulting squash parent.
  const reply = await readGitHub(`${prPath}/merge`, { method: 'PUT', body: { sha: candidate.head, merge_method: 'squash' } });
  if (reply?.merged !== true || !SHA.test(reply.sha ?? '')) return 'held';
  if (!await readMergedPullCommit(readGitHub, await readGitHub(prPath), candidate, branch, reply.sha)) {
    throw new Error('Toonflow 合并后的 PR 身份或 squash 父提交不符');
  }
  return 'merged';
}
