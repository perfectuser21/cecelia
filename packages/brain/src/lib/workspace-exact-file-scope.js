const WORKSPACE = 'zenithjoy-workspace';
const WORKSPACE_REPOSITORIES = new Set([WORKSPACE, `perfectuser21/${WORKSPACE}`]);

function isExactRepositoryPath(file) {
  if (typeof file !== 'string' || !file || file.trim() !== file || /[\\\p{Cc}]/u.test(file)) {
    return false;
  }
  return file.split('/').every(segment => (
    segment && segment !== '.' && segment !== '..' && !segment.startsWith('-')
  ));
}

/**
 * Locate one published capability that explicitly owns the given path.
 * The caller supplies its existing transaction client and keeps the locks through
 * the routing receipt and task insert.
 */
async function queryFileScope(client, repo, file, lockClause, sourceRepo) {
  if (!isExactRepositoryPath(file)) return null;
  let binding = 'mapping.scope_key = $1';
  let args = [WORKSPACE, file];
  if (sourceRepo == null) {
    if (!WORKSPACE_REPOSITORIES.has(repo)) return null;
  } else {
    const slug = sourceRepo.toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/u.test(slug) || ![slug, slug.split('/')[1]].includes(repo.toLowerCase())) return null;
    binding = `(lower(mapping.adapter_config->>'source_repo') = $3 OR (
      mapping.adapter_config->>'source_repo' IS NULL AND mapping.scope_key = mapping.repo
      AND mapping.adapter_config->'aliases' @> jsonb_build_array($3::text)))`;
    args = [repo, file, slug];
  }

  const { rows } = await client.query(
    `SELECT mapping.scope_key, node.node_key, manifest.id AS manifest_version_id,
            projection.id AS projection_run_id
       FROM map_scope_repositories AS mapping
       JOIN map_projection_runs AS projection
         ON projection.scope_key = mapping.scope_key AND projection.status = 'active'
       JOIN map_manifest_versions AS manifest
         ON manifest.id = projection.manifest_version_id
        AND manifest.scope_key = mapping.scope_key AND manifest.status = 'active'
       JOIN map_projection_nodes AS node
         ON node.run_id = projection.id AND node.node_type = 'capability'
      WHERE mapping.repo = $1 AND ${binding}
        AND jsonb_typeof(node.attributes->'exact_paths') = 'array'
        AND node.attributes->'exact_paths' @> jsonb_build_array($2::text)
      ${lockClause}`,
    args,
  );
  return rows.length === 1 ? rows[0] : null;
}

export function locateWorkspaceFileScope(client, repo, file, sourceRepo) {
  return queryFileScope(client, repo, file, 'FOR SHARE OF mapping, projection, manifest, node', sourceRepo);
}

export function previewWorkspaceFileScope(client, repo, file, sourceRepo) {
  return queryFileScope(client, repo, file, '', sourceRepo);
}
