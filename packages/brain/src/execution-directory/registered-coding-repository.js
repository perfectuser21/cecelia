import shared from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { directory } from './directory.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from '../lib/dispatch-receipt-authority.js';

const { FULL_REPO, REGISTERED_PROFILES, codingBaseBranch, validBaseBranch } = shared;
const fail = code => Object.assign(new Error(code), {code});
const MACHINE = 'us-mac-m4';

export function registeredProfile(repo, lane) {
  return typeof repo === 'string' && FULL_REPO.test(repo) && !codingBaseBranch(repo) ? REGISTERED_PROFILES[lane] : null;
}

export function isExactRegisteredGrant(grant, repo, lane) {
  return Boolean(grant && grant.account_id === 'team6' && grant.surface === 'harness' && grant.provider === 'codex'
    && grant.profile_id === registeredProfile(repo, lane) && grant.evidence_task_id == null
    && Array.isArray(grant.repo_scope) && grant.repo_scope.length === 1 && grant.repo_scope[0] === repo);
}

export function registeredPhysicalRepo(row, executionDirectory = directory) {
  const repo = row.adapter_config?.source_repo;
  if (!registeredProfile(repo, 'coding') || ![repo, repo.split('/')[1]].includes(row.repo)) return null;
  return hasRegisteredGrants(repo, executionDirectory) ? repo : null;
}

export function hasRegisteredGrants(repo, executionDirectory = directory) {
  if (!registeredProfile(repo, 'coding')) return false;
  for (const lane of ['coding','qa']) {
    const match = executionDirectory.matches({machineId:MACHINE, surface:'harness', provider:'codex', account:'team6',
      profileId:registeredProfile(repo, lane), repo});
    if (!isExactRegisteredGrant(match?.grant, repo, lane)) return false;
  }
  return true;
}

export async function readRegisteredBase(repo, read = fetch) {
  if (!registeredProfile(repo,'coding')) throw fail('routing_evidence_invalid');
  const { resolveGitHubToken } = await import('../github-credentials.js');
  const token = await resolveGitHubToken();
  const options = { redirect:'error', signal:AbortSignal.timeout(10000),
    headers:{Accept:'application/vnd.github+json', Authorization:`Bearer ${token}` } };
  const root = `https://api.github.com/repos/${repo}`;
  async function get(url) {
    const response = await read(url, options);
    if (!response.ok) throw fail('routing_evidence_unavailable');
    return response.json();
  }
  const metadata = await get(root);
  const branch = metadata.default_branch;
  if (metadata.full_name !== repo || !validBaseBranch(branch)) throw fail('routing_evidence_invalid');
  const ref = await get(`${root}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`);
  if (ref.ref !== `refs/heads/${branch}` || ref.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) {
    throw fail('routing_evidence_invalid');
  }
  return {base_repo:repo, base_ref:ref.ref, base_sha:ref.object.sha};
}

export async function assertRegisteredCodingRoute(db, task, repo) {
  const payload = task.payload ?? {};
  const route = await readDispatchRoutingReceipt(db, task, {latest:true});
  assertDispatchRoutingReceipt(task, route);
  if (!shared.isRegisteredCodingTask(task) || !route || route.evidence?.registered_coding !== true
    || route.evidence?.base_repo !== repo || payload.base_repo !== repo
    || ![repo,repo.split('/')[1]].includes(route.repo) || route.evidence.base_ref !== payload.base_ref
    || !payload.base_ref?.startsWith('refs/heads/') || !validBaseBranch(payload.base_ref.slice(11))
    || route.evidence.branch !== payload.branch || route.evidence.base_sha !== payload.base_sha) {
    throw fail('registered_coding_identity_mismatch');
  }
  const {rows} = await db.query(`SELECT repo FROM map_scope_repositories WHERE repo=$1
    AND adapter_config->>'source_repo'=$2 FOR SHARE`, [route.repo,repo]);
  if (rows.length !== 1) throw fail('registered_coding_identity_mismatch');
  return route;
}
