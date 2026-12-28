import { digestMapManifest } from './map-manifest-schema.js';
import { digestMapProjection, MAP_PROJECTOR_VERSION } from './map-projector.js';

export async function validF1Projection(db, scope, { allowLegacyExact = false, historical = false } = {}) {
  const { rows: [run] } = await db.query(`SELECT p.scope_key,p.manifest_version_id,p.manifest_digest,
      p.projection_digest,p.projector_version,p.fact_revisions,m.manifest,m.digest AS stored_manifest_digest
    FROM map_projection_runs p JOIN map_manifest_versions m ON m.id=p.manifest_version_id
    WHERE p.id=$1 AND p.scope_key='cecelia' AND p.status IN ('active','superseded')
      AND m.scope_key='cecelia' AND ${historical ? "m.status IN ('active','superseded')" : "m.status='active'"} FOR SHARE OF p,m`, [scope.projection_run_id]);
  if (!run || (run.projector_version !== MAP_PROJECTOR_VERSION
      && !(allowLegacyExact && run.projector_version === '2.0.0-brain-bindings')) || run.scope_key !== scope.scope_key
    || run.manifest_version_id !== scope.manifest_version_id || run.manifest_digest !== scope.manifest_digest
    || run.projection_digest !== scope.projection_digest || run.stored_manifest_digest !== run.manifest_digest
    || digestMapManifest(run.manifest) !== run.manifest_digest) return false;
  if (run.projector_version === '2.0.0-brain-bindings') return true;
  const { rows: nodes } = await db.query(`SELECT node_id,node_type,node_key,name,source_refs,attributes
    FROM map_projection_nodes WHERE run_id=$1 FOR SHARE`, [scope.projection_run_id]);
  const { rows: edges } = await db.query(`SELECT edge_id,edge_type,edge_key,from_node_id,to_node_id,source_refs,attributes
    FROM map_projection_edges WHERE run_id=$1 FOR SHARE`, [scope.projection_run_id]);
  nodes.sort((a,b) => a.node_id.localeCompare(b.node_id));
  edges.sort((a,b) => a.edge_id.localeCompare(b.edge_id));
  return digestMapProjection({ scope_key:run.scope_key, manifest_digest:run.manifest_digest,
    fact_revisions:run.fact_revisions, projector_version:run.projector_version, nodes, edges }) === run.projection_digest;
}
