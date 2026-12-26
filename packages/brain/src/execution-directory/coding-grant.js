import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { currentNode, directory, MANAGED_CODING_PROFILE, WORKSPACE_CODING_PROFILE } from './directory.js';
import { isExactRegisteredGrant, registeredProfile } from './registered-coding-repository.js';

const { TOONFLOW, WORKSPACE_REPO, codingBaseBranch } = managed;
const repoGrants = new Map([
  [WORKSPACE_REPO, WORKSPACE_CODING_PROFILE],
  [TOONFLOW.repo, TOONFLOW.codingProfile],
]);
export const profileFor = repo => repoGrants.get(repo) ?? registeredProfile(repo) ?? MANAGED_CODING_PROFILE;

export function scopedGrantDenial(repo, grant) {
  if (registeredProfile(repo)) {
    return isExactRegisteredGrant(grant, repo) ? null : 'registered_coding_grant_denied';
  }
  if (!repoGrants.has(repo)) return null;
  if (grant?.account_id !== 'team6' || grant.profile_id !== profileFor(repo)
    || grant.evidence_task_id != null || grant.repo_scope?.length !== 1 || grant.repo_scope[0] !== repo) {
    return repo === TOONFLOW.repo ? 'toonflow_coding_grant_denied' : 'workspace_coding_grant_denied';
  }
  return null;
}

// 主机额度只计一次。具体任务启动时仍在事务内重验该仓库和账号。
export function hasManagedCodingGrant(machineId) {
  return currentNode(machineId)?.grants.some(grant => {
    if (grant.surface !== 'harness' || grant.provider !== 'codex' || !Array.isArray(grant.repo_scope)) return false;
    return grant.repo_scope.some(repo => {
      if (!codingBaseBranch(repo) && !registeredProfile(repo)) return false;
      const profileId = profileFor(repo);
      if (grant.profile_id !== profileId) return false;
      const match = directory.matches({
        machineId, surface: 'harness', provider: 'codex', account: grant.account_id, profileId, repo,
      });
      return match?.grant === grant && !scopedGrantDenial(repo, grant);
    });
  }) ?? false;
}
