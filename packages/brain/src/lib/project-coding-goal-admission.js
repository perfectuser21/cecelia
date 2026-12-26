import { normalizeRepoHint, routeWork } from '../work-router.js';
import { loadRepositoryFacts } from '../work-routing-repository.js';

const base = Object.freeze({
  pathway: 'brain_codex_dev_pstack',
  workflow_directory: 'separate',
});

function result(blockers = []) {
  return { allowed: blockers.length === 0, blockers, ...base };
}

function repositoryHint(project) {
  return project.repo_path ?? project.metadata?.repo_path ?? null;
}

export function projectCodingGoalAdmission(project, repositoryFacts) {
  const repoHint = repositoryHint(project);
  if (typeof repoHint !== 'string' || !repoHint.trim()) return result(['repository_missing']);
  const normalizedRepo = normalizeRepoHint(repoHint);

  try {
    const route = routeWork({
      source: 'api',
      source_id: `project-coding-goal:${project.id}`,
      title: project.name,
      mutation_intent: 'write',
      declared_domain: 'coding',
      declared_change_kind: 'capability_change',
      requested_task_type: 'codex_dev',
      repo_hint: normalizedRepo,
      map_scope_hint: repositoryFacts
        .filter(fact => [fact.repo, fact.source_repo, ...(fact.aliases ?? [])]
          .some(alias => normalizeRepoHint(alias) === normalizedRepo))
        .map(fact => fact.scope_key),
    }, repositoryFacts);
    return route.pipeline === 'agent_development' && route.canonical_task_type === 'codex_dev'
      ? result()
      : result(['repository_not_admitted']);
  } catch (error) {
    if (error.message === 'repo_unknown') return result(['repository_not_registered']);
    if (error.message === 'agent_repo_unsupported') return result(['repository_not_admitted']);
    return result(['routing_unavailable']);
  }
}

export async function readProjectCodingGoalAdmission(db, project) {
  return projectCodingGoalAdmission(project, await loadRepositoryFacts(db));
}
