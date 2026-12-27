import { digest } from '../orchestrator/commander-decision.js';

export const F1_RESOLVER = 'director-cecelia-f1-v1';

export function freezeDirectorScope(request, selected, exactPaths, row, resolver = 'director-exact-scope-v1', extra = {}) {
  const frozen = {
    status: 'frozen', request_id: request.request_id, map_node: selected, exact_paths: exactPaths,
    scope_key: row.scope_key, projection_run_id: row.projection_run_id,
    projection_digest: row.projection_digest, manifest_version_id: row.manifest_version_id,
    manifest_digest: row.manifest_digest, resolver, ...extra,
  };
  return { ...frozen, digest: digest(frozen) };
}
