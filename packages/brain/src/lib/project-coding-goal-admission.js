import { routeWork } from '../work-router.js';
import { assertMutationMapScopeResolvable, loadRepositoryFacts } from '../work-routing-repository.js';
import { directorCodingAdmission, directorCodingRoutingRequest } from '../workflow-foundation/director.js';

const base = {
  pathway: 'brain_codex_dev_pstack',
  workflow_directory: 'separate',
};

function result(blockers = []) {
  return { allowed: blockers.length === 0, blockers, ...base };
}

export async function projectCodingGoalAdmission(db, project, repositoryFacts, grant) {
  try {
    const request = directorCodingRoutingRequest({ title: project.name }, grant, {
      sourceId: `project-coding-goal:${project.id}`,
      metadata: {}, task: { project_id: project.id, area_id: project.area_id },
    });
    const route = routeWork(request, repositoryFacts);
    await assertMutationMapScopeResolvable(db, route);
    return route.pipeline === 'agent_development' && route.canonical_task_type === 'codex_dev'
      ? result()
      : result(['repository_not_admitted']);
  } catch (error) {
    if (error.message === 'repo_unknown') return result(['repository_not_registered']);
    if (error.message === 'agent_repo_unsupported') return result(['repository_not_admitted']);
    return result(['routing_unavailable']);
  }
}

export async function readProjectCodingGoalAdmission(db, project, env = process.env) {
  const admission = await directorCodingAdmission(db, project, env);
  if (admission.reason !== 'admitted') return result([admission.reason]);
  return projectCodingGoalAdmission(db, project, await loadRepositoryFacts(db), admission.grant);
}
