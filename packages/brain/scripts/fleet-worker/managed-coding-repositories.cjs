'use strict';

const ordinaryCodingRepos = new Set(['perfectuser21/cecelia', 'perfectuser21/zenithjoy-workspace']);

const TOONFLOW = Object.freeze({
  repo: 'perfectuser21/zenithjoy-toonflow',
  registry: 'zenithjoy-toonflow',
  scope: 'toonflow_managed_coding',
  branch: 'master',
  baseRef: 'refs/heads/master',
  codingProfile: 'managed-coding-toonflow',
  qaProfile: 'managed-coding-toonflow-qa',
});

const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';

function supportsProtectedShipping(repo) {
  return repo === TOONFLOW.repo || repo === WORKSPACE_REPO;
}

function supportsOrdinaryManagedCoding(registryRepo) {
  if (typeof registryRepo !== 'string') return false;
  return ordinaryCodingRepos.has(registryRepo.includes('/') ? registryRepo : `perfectuser21/${registryRepo}`);
}

function codingBaseBranch(repo) {
  if (repo === TOONFLOW.repo) return TOONFLOW.branch;
  return ordinaryCodingRepos.has(repo) ? 'main' : null;
}

function hasToonflowCodingScope(scope) {
  return Array.isArray(scope) && scope.length === 1 && scope[0] === TOONFLOW.scope;
}

function matchesToonflowCodingPayload(payload) {
  return payload?.repo === TOONFLOW.registry && payload.base_repo === TOONFLOW.repo
    && payload.base_ref === TOONFLOW.baseRef && hasToonflowCodingScope(payload.map_scope)
    && /^cp-[a-z0-9][a-z0-9_-]{0,119}$/.test(payload.branch ?? '')
    && /^[a-f0-9]{40}$/.test(payload.base_sha ?? '');
}

function matchesToonflowCodingRoute(route) {
  const identity = { repo: route?.payload_repo, base_repo: route?.payload_base_repo, base_ref: route?.payload_base_ref,
    map_scope: route?.map_scope, branch: route?.payload_branch, base_sha: route?.payload_base_sha };
  return matchesToonflowCodingPayload(identity) && route.repo === TOONFLOW.registry
    && route.pipeline === 'agent_development' && route.impact_contract_required === false
    && route.receipt_id != null && route.receipt_id === route.payload_receipt_id
    && route.evidence?.base_ref === identity.base_ref && route.evidence?.base_sha === identity.base_sha
    && route.evidence?.branch === identity.branch;
}

module.exports = { TOONFLOW, WORKSPACE_REPO, supportsProtectedShipping, codingBaseBranch, supportsOrdinaryManagedCoding, hasToonflowCodingScope, matchesToonflowCodingPayload, matchesToonflowCodingRoute };
