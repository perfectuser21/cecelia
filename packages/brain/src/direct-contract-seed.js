const DIRECT_EXECUTION_PROFILES = new Set(['hotfix-v1', 'parameter-only-v1']);
const DIRECT_SEED_TITLE_MAX_BYTES = 4 * 1024;
const DIRECT_SEED_OBJECTIVE_MAX_BYTES = 64 * 1024;

function assertDirectSeedByteLimits(title, objective) {
  if (
    Buffer.byteLength(title, 'utf8') > DIRECT_SEED_TITLE_MAX_BYTES
    || Buffer.byteLength(objective, 'utf8') > DIRECT_SEED_OBJECTIVE_MAX_BYTES
  ) {
    const error = new Error('DIRECT_PROFILE_CONTRACT_SEED_SIZE_LIMIT');
    error.code = 'DIRECT_PROFILE_CONTRACT_SEED_SIZE_LIMIT';
    throw error;
  }
}

export function normalizeDirectContractSeed(request, decision) {
  const executionProfile = decision.execution_profile_override
    ?? decision.default_execution_profile;
  if (decision.work_kind !== 'coding_mutation'
      || !DIRECT_EXECUTION_PROFILES.has(executionProfile)) return null;
  const title = String(request.title ?? '').trim();
  const objective = String(request.description ?? '').trim() || title;
  assertDirectSeedByteLimits(title, objective);
  return Object.freeze({
    contract_version: 'direct-profile-contract-seed/v1',
    title,
    objective,
    execution_profile: executionProfile,
  });
}
