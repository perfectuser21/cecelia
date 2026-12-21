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

const REGISTERED_PROFILES = Object.freeze({coding: 'managed-coding-registered', qa: 'managed-coding-registered-qa'});
const FULL_REPO = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function isRegisteredCodingTask(task) {
  const payload = task?.payload;
  return task?.task_type === 'codex_dev' && payload?.registered_coding === true && FULL_REPO.test(payload?.base_repo) && !codingBaseBranch(payload.base_repo)
    && payload?.work_kind === 'coding_mutation' && typeof payload.base_ref === 'string' && payload.base_ref.startsWith('refs/heads/');
}
function validBaseBranch(value) {
  return typeof value === 'string' && value.length <= 255 && !value.startsWith('-') && value !== '@'
    && !value.includes('..') && !value.includes('@{') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
}
function resolveRegisteredWorkerBaseBranch(cfg, repo) {
  if (!FULL_REPO.test(repo) || codingBaseBranch(repo) || !Object.hasOwn(cfg?.repositories ?? {}, repo)
    || !Object.hasOwn(cfg?.registered_products ?? {}, repo)) return null;
  const product = cfg.registered_products[repo];
  const location = cfg.repositories[repo];
  if (typeof location !== 'string' || !require('node:path').isAbsolute(location) || !validBaseBranch(product?.base_branch)) return null;
  const commonCredential = product.github_credential === 'worker' && product.github_credential_file === undefined;
  const scopedCredential = product.github_credential === undefined && typeof product.github_credential_file === 'string'
    && require('node:path').isAbsolute(product.github_credential_file);
  return commonCredential || scopedCredential ? product.base_branch : null;
}

function managedRuntimeFailure(payload, cfg = {}) {
  const choices = [payload.executor, payload.pstack_runtime, cfg.pstack_runtime];
  if (choices.includes('cursor')) return { code: 96, reason: 'poteto_cursor_isolation_unsupported' };
  if (choices.some(value => value !== undefined && value !== 'codex'))
    return { code: 97, reason: 'poteto_runtime_not_admitted' };
  return null;
}

module.exports = { managedRuntimeFailure, WORKSPACE_REPO, supportsProtectedShipping, isRegisteredCodingTask, REGISTERED_PROFILES, FULL_REPO, validBaseBranch, resolveRegisteredWorkerBaseBranch, TOONFLOW, codingBaseBranch, supportsOrdinaryManagedCoding, hasToonflowCodingScope, matchesToonflowCodingPayload, matchesToonflowCodingRoute };
