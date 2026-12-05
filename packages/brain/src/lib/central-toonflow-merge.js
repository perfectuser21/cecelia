import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const { TOONFLOW } = managedRepositories;
const REPOSITORY = `repos/${TOONFLOW.repo}`;
const REPOSITORY_ID = 1454083484;
const MERGE_ACTOR = { id: 150162294, login: 'perfectuser21' };
const SHA = /^[a-f0-9]{40}$/;

function matchesPull(pull, candidate, branch) {
  const isExpectedRepo = repo => repo?.id === REPOSITORY_ID && repo.full_name === TOONFLOW.repo;
  return pull?.number === candidate.pr && pull.html_url === candidate.url
    && pull.draft === false && isExpectedRepo(pull.head?.repo) && isExpectedRepo(pull.base?.repo)
    && pull.head.ref === branch && pull.head.sha === candidate.head && pull.base.ref === TOONFLOW.branch
    && pull.base.repo.default_branch === TOONFLOW.branch;
}

async function verifyMergedPull(readGitHub, pull, candidate, branch, mergeSha) {
  if (!matchesPull(pull, candidate, branch) || pull.state !== 'closed' || pull.merged !== true
    || pull.base.sha !== candidate.base || !Number.isFinite(Date.parse(pull.merged_at)) || !SHA.test(pull.merge_commit_sha ?? '')
    || (mergeSha && pull.merge_commit_sha !== mergeSha)) return false;
  const commit = await readGitHub(`${REPOSITORY}/git/commits/${pull.merge_commit_sha}`);
  return commit?.sha === pull.merge_commit_sha && commit.parents?.length === 1 && commit.parents[0]?.sha === candidate.base;
}

export async function mergeProtectedToonflowCandidate(candidate, branch, readGitHub, verifyNative) {
  const prPath = `${REPOSITORY}/pulls/${candidate.pr}`;
  const openCandidate = pull => matchesPull(pull, candidate, branch)
    && pull.state === 'open' && pull.merged === false && pull.base.sha === candidate.base;

  const observed = await readGitHub(prPath);
  if (observed?.state === 'closed') {
    return await verifyMergedPull(readGitHub, observed, candidate, branch) ? 'observed' : 'held';
  }
  if (!openCandidate(observed)) return 'held';

  const [actor, protection, native] = await Promise.all([
    readGitHub('user'),
    readGitHub(`${REPOSITORY}/branches/${TOONFLOW.branch}/protection`),
    verifyNative(),
  ]);
  const checks = protection?.required_status_checks;
  if (actor?.id !== MERGE_ACTOR.id || actor.login !== MERGE_ACTOR.login || protection?.enforce_admins?.enabled !== true
    || protection.required_conversation_resolution?.enabled !== true || !protection.required_pull_request_reviews
    || protection.allow_force_pushes?.enabled !== false || protection.allow_deletions?.enabled !== false
    || checks?.strict !== true || !Array.isArray(checks.checks)
    || !checks.checks.some(check => check?.context === 'Toonflow PR regression' && check.app_id === 15368)
    || !native) return 'held';

  const [current, master] = await Promise.all([
    readGitHub(prPath),
    readGitHub(`${REPOSITORY}/git/ref/heads/${TOONFLOW.branch}`),
  ]);
  if (!openCandidate(current) || master?.ref !== TOONFLOW.baseRef || master.object?.type !== 'commit'
    || master.object.sha !== candidate.base) return 'held';

  // GitHub checks the requested HEAD atomically and enforces the ordinary branch rules.
  // The frozen base is read before the request and verified on the resulting squash parent.
  const reply = await readGitHub(`${prPath}/merge`, { method: 'PUT', body: { sha: candidate.head, merge_method: 'squash' } });
  if (reply?.merged !== true || !SHA.test(reply.sha ?? '')) return 'held';
  if (!await verifyMergedPull(readGitHub, await readGitHub(prPath), candidate, branch, reply.sha)) {
    throw new Error('Toonflow 合并后的 PR 身份或 squash 父提交不符');
  }
  return 'merged';
}
