import { resolveGitHubToken } from '../github-credentials.js';
import { registerImplementationRepository } from '../lib/implementation-ci-snapshot.js';
import { queueRepositoryOnboarding } from './repository-onboarding.js';
import { loadRepositoryFacts } from '../work-routing-store.js';

const OWNER = 'perfectuser21';
const HOUR_MS = 60 * 60 * 1000;
let nextCheckAt = 0;

async function listOwnedRepositories(fetchFn, token) {
  const options = {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
    redirect: 'error', signal: AbortSignal.timeout(45_000),
  };
  async function github(path) {
    const response = await fetchFn('https://api.github.com' + path, options);
    if (!response.ok) throw Error('github_repository_discovery_http_' + response.status);
    return response.json();
  }
  if ((await github('/user')).login !== OWNER) throw Error('github_repository_owner_mismatch');

  const repos = new Map();
  for (let page = 1; ; page++) {
    const rows = await github('/user/repos?affiliation=owner&sort=full_name&direction=asc&per_page=100&page=' + page);
    if (!Array.isArray(rows)) throw Error('github_repository_page_invalid');
    for (const row of rows) {
      if (row.owner?.login !== OWNER || row.archived === true) continue;
      if (row.archived !== false || !Number.isSafeInteger(row.id) || row.id <= 0
          || !/^[A-Za-z0-9_.-]{1,100}$/.test(row.name) || row.full_name !== OWNER + '/' + row.name) {
        throw Error('github_repository_identity_invalid');
      }
      repos.set(row.id, row);
    }
    if (rows.length < 100) return [...repos.values()];
  }
}

export async function reconcileOwnedRepositories(pool, {
  fetchFn = fetch, getToken = resolveGitHubToken, readFacts = loadRepositoryFacts,
  register = registerImplementationRepository, followUp,
} = {}) {
  const repos = await listOwnedRepositories(fetchFn, await getToken());
  const facts = await readFacts(pool);
  const scopes = new Set(facts.map(fact => fact.scope_key));
  const failures = [];
  const verified = [];
  let created = 0;
  for (const repo of repos) {
    const name = repo.name.toLowerCase();
    const slug = repo.full_name.toLowerCase();
    const matches = facts.filter(fact => [fact.repo, ...fact.aliases]
      .some(alias => [name, slug].includes(alias.toLowerCase())));
    if (matches.length === 1 && [matches[0].repo, ...matches[0].aliases]
      .some(alias => alias.toLowerCase() === slug)) {
      verified.push({id: repo.id, source: repo.full_name, scope: matches[0].scope_key});
      continue;
    }
    if (matches.length) {
      failures.push(repo.full_name + ' ambiguous_identity');
      continue;
    }
    // Preserve the existing scope name when valid. A GitHub id handles punctuation and occupied names.
    const scope = /^[a-z][a-z0-9-]*$/.test(name) && !name.startsWith('github-id-') && !scopes.has(name)
      ? name : 'github-id-' + repo.id;
    if (scopes.has(scope)) {
      failures.push(repo.full_name + ' scope_conflict');
      continue;
    }
    try {
      const result = await register(pool, {
        scope_key: scope, repo: repo.name, adapter_key: 'legacy-ledger-v1',
        adapter_config: { source_repo: repo.full_name },
      });
      if (result.created) created++;
      scopes.add(scope);
      verified.push({id: repo.id, source: repo.full_name, scope});
    } catch (error) {
      failures.push(repo.full_name + ' ' + (error.code || 'registration_failed'));
    }
  }
  const investigations = followUp ? await followUp(pool, verified) : undefined;
  if (failures.length) throw Error('repository_discovery_failed: ' + failures.join(', '));
  return { owned: repos.length, created, ...(followUp && { investigations }) };
}

export async function runRepositoryDiscovery(pool) {
  const now = Date.now();
  if (now < nextCheckAt) return { skipped: true, reason: 'interval_gate' };
  nextCheckAt = now + HOUR_MS;
  return reconcileOwnedRepositories(pool, {followUp: queueRepositoryOnboarding});
}
