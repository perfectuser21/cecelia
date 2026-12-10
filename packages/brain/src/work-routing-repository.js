import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { registeredPhysicalRepo, readRegisteredBase, registeredProfile } from './execution-directory/registered-coding-repository.js';
import { isCanonicalTaskBranch } from './orchestrator/workspace-spec.js';

export const GIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

function repositoryRoot(repo, repositoryFacts) {
  const fact = repositoryFacts.find((candidate) => candidate.repo === repo);
  if (repo === 'cecelia' && process.env.REPO_ROOT) return process.env.REPO_ROOT;
  if (repo === 'zenithjoy-workspace' && process.env.REPO_ROOT_ZENITHJOY) {
    return process.env.REPO_ROOT_ZENITHJOY;
  }
  if (repo === 'zenithjoy-skills' && process.env.REPO_ROOT_ZENITHJOY_SKILLS) return process.env.REPO_ROOT_ZENITHJOY_SKILLS;
  return fact?.path || process.cwd();
}

export async function resolveCanonicalRoutingEvidence(request, repositoryFacts) {
  let branch = request.branch;
  if (branch == null) {
    const suffix = createHash('sha256').update(`${request.source}:${request.source_id}`).digest('hex').slice(0, 8);
    if (['zenithjoy-workspace', 'perfectuser21/zenithjoy-workspace'].includes(request.repo)) {
      const utcTimestamp = new Date().toISOString().slice(5, 16).replace(/\D/g, '');
      branch = `cp-${utcTimestamp}-route-${suffix}`;
    } else {
      branch = `cp-route-${request.source}-${suffix}`;
    }
  }
  let baseSha = request.base_sha ?? null;
  const source = repositoryFacts.find(fact => fact.repo === request.repo)?.source_repo;
  if (!baseSha && registeredProfile(source, 'coding')) baseSha = (await readRegisteredBase(source)).base_sha;
  if (!baseSha) {
    try {
      baseSha = execFileSync(
        'git',
        ['rev-parse', '--verify', 'origin/main^{commit}'],
        {
          cwd: repositoryRoot(request.repo, repositoryFacts),
          encoding: 'utf8',
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
        },
      ).trim();
    } catch {
      const error = new Error('routing_evidence_unavailable');
      error.code = 'routing_evidence_unavailable';
      throw error;
    }
  }
  if (!isCanonicalTaskBranch(branch) || !GIT_SHA_PATTERN.test(baseSha)) {
    const error = new Error('routing_evidence_invalid');
    error.code = 'routing_evidence_invalid';
    throw error;
  }
  return Object.freeze({ branch, base_sha: baseSha });
}

export async function loadRepositoryFacts(client) {
  const result = await client.query(
    `SELECT scope_key, repo, adapter_config
       FROM map_scope_repositories
      ORDER BY scope_key, repo`,
  );
  return result.rows.map(row => {
    const source = row.adapter_config?.source_repo;
    const physical = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source ?? '') && [source,source.split('/')[1]].includes(row.repo);
    return {
    scope_key: row.scope_key,
    repo: row.repo,
    path: row.adapter_config?.path ?? null,
    ...(physical && {source_repo:source}),
    ...(registeredPhysicalRepo(row) && {managed_coding_repo:source}),
    aliases: [...new Set([...(Array.isArray(row.adapter_config?.aliases) ? row.adapter_config.aliases : []),
      ...(physical ? [source,source.split('/')[1],`https://github.com/${source}.git`,`git@github.com:${source}.git`] : []),
    ])],
    };
  });
}
