import { isDeepStrictEqual } from 'node:util';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { canonicalAssertionCommandText } from './gp-assertion-command.js';
import { assertionDigest } from './journey-assertion-receipt.js';
import { digestMapManifest } from './map-manifest-schema.js';
import {
  CANVAS_ASSERTION_REF, CANVAS_REGISTRY_CONFIG, CANVAS_SOURCE as source,
  CANVAS_SOURCE_PROTOCOL, canvasPolicyDigest, canvasSourceFailure, isCanvasRepository,
} from './canvas-batch-source-policy.js';

export const canvasGraphEdges = source.imports.map(([src_path, dst_path, specifier]) => ({
  src_path, dst_path, edge_type: 'import', detail: { specifier },
}));

const binding = (entity_type, entity_id) => ({ entity_type, entity_id, ...CANVAS_REGISTRY_CONFIG });
export const canvasManifest = {
  schema_version: 1,
  scope_key: source.scope_key,
  source_decision_id: source.decision_id,
  value_streams: [{
    key: source.stream_key, name: '公域曝光', perceiver: '社交媒体电商素材团队', order: 1,
    brain_binding: binding('value_stream', source.stream_id),
  }],
  capabilities: [{
    key: source.node_key, name: '批量混剪', value_stream_key: source.stream_key, order: 1,
    exact_paths: source.implementation_paths, brain_binding: binding('capability', source.capability_id),
  }],
  boundaries: [],
  crosscut_pool: [],
  shared_prerequisites: { applicable: false, items: [], reason: '固定切片未登记跨价值流前置' },
};
const manifestDigest = digestMapManifest(canvasManifest);
const nodeOnly = keys => Array.isArray(keys) && keys.length === 1 && keys[0] === source.node_key;
const canonicalEdges = edges => edges.map(edge => JSON.stringify([
  edge.src_path, edge.dst_path, edge.edge_type, edge.detail?.specifier, Object.keys(edge.detail ?? {}).sort(),
])).sort();
const edgeProof = canonicalEdges(canvasGraphEdges);

export async function readCanvasSourceSlice(db) {
  const { rows: [row] } = await db.query(
    `SELECT s.*, m.manifest, m.digest AS manifest_digest, m.version AS manifest_version,
            p.fact_revisions, n.name, n.attributes, g.row_count, g.scanner_version,
            c.assertion_ref, c.assertion_revision,
            (SELECT jsonb_agg(to_jsonb(e) - 'repo' - 'source_revision' - 'id' - 'created_at')
               FROM graph_edge_snapshots AS e
              WHERE e.repo=s.repo AND e.source_revision=s.source_revision) AS graph_edges
       FROM canvas_batch_source_slices s
       JOIN map_scope_repositories reg ON reg.scope_key=s.scope_key AND reg.repo=s.repo
       JOIN map_manifest_versions m ON m.id=s.manifest_version_id AND m.scope_key=s.scope_key AND m.status='active'
       JOIN map_projection_runs p ON p.manifest_version_id=m.id AND p.scope_key=s.scope_key
         AND p.manifest_digest=m.digest AND p.projection_digest=s.projection_digest AND p.status='active'
       JOIN map_projection_nodes n ON n.run_id=p.id AND n.node_type='capability' AND n.node_key=$4
       JOIN graph_snapshot_versions g ON g.repo=s.repo AND g.source_revision=s.source_revision
       JOIN workflow_activity_refs ar ON ar.id=s.activity_ref_id AND ar.active AND ar.workflow_id=$5
         AND ar.slot_key=$9 AND ar.source_repo=s.source_repo AND ar.source_commit=s.source_revision AND ar.source_path=$11
       JOIN workflows w ON w.id=ar.workflow_id AND w.key=$6 AND w.status='active' AND w.capability_id=$7
       JOIN capabilities cap ON cap.id=w.capability_id AND cap.parent_journey_id=$8 AND cap.status='active'
         AND cap.capability_code=$10
       JOIN value_streams stream ON stream.id=cap.parent_journey_id AND stream.status='active'
       JOIN decisions d ON d.id=m.source_decision_id AND d.status='active'
       JOIN activities a ON a.id=ar.activity_id AND a.activity_key=$9 AND a.capability_key=$6
         AND a.status IN ('planned','in_progress','done')
       JOIN steps st ON st.id=s.step_id AND st.activity_id=a.id AND st.active AND st.key=$9
         AND st.source_sha256=$14
       JOIN activity_cells c ON c.id=s.assertion_cell_id AND c.step_id=a.id AND c.journey_id=cap.id
         AND c.cell_key=$9 AND c.assertion_source_repo=s.source_repo AND c.status <> 'skipped'
         AND c.step_id_ref=st.id AND c.cell_level='step'
      WHERE s.scope_key=$1 AND s.repo=$1 AND s.source_repo=$2 AND s.source_revision=$3
        AND reg.adapter_key=$12 AND reg.adapter_config=$13::jsonb`,
    [source.scope_key, source.source_repo, source.source_revision, source.node_key,
      source.workflow_id, source.workflow_key, source.capability_id, source.stream_id,
      source.activity_key, source.capability_code, source.implementation_entry,
      CANVAS_SOURCE_PROTOCOL, JSON.stringify(CANVAS_REGISTRY_CONFIG), source.blobs[source.assertion_path].sha256],
  );
  if (!row || row.policy_sha256 !== canvasPolicyDigest || row.manifest_digest !== manifestDigest
    || digestMapManifest(row.manifest) !== manifestDigest
    || !isDeepStrictEqual(row.fact_revisions, { [source.scope_key]: source.source_revision })
    || row.attributes?.mapping_status !== 'verified'
    || !isDeepStrictEqual(row.attributes?.brain_binding, canvasManifest.capabilities[0].brain_binding)
    || !isDeepStrictEqual(row.attributes?.exact_paths, source.implementation_paths)
    || (row.attributes.path_prefixes ?? []).length !== 0
    || row.scanner_version !== CANVAS_SOURCE_PROTOCOL
    || Number(row.row_count) !== edgeProof.length
    || !isDeepStrictEqual(canonicalEdges(row.graph_edges ?? []), edgeProof)
    || row.assertion_ref !== CANVAS_ASSERTION_REF || Number(row.assertion_revision) !== 1) {
    throw canvasSourceFailure('canvas_source_slice_unavailable');
  }
  return row;
}

export async function canvasRoutingEvidence(db, decision) {
  if (decision.pipeline !== 'headed_development' || !nodeOnly(decision.map_scope)) {
    throw canvasSourceFailure('routing_map_scope_unresolved');
  }
  if (decision.evidence.base_sha !== source.source_revision) {
    throw canvasSourceFailure('canvas_source_revision_mismatch');
  }
  const row = await readCanvasSourceSlice(db);
  return { ...decision.evidence, canvas_source_slice: row.policy_sha256 };
}

export async function resolveCanvasImpactRadius(db, input, gitOptions) {
  const scopes = [input.scope, input.scope_key].filter(value => value !== undefined);
  if (scopes.some(scope => scope !== source.scope_key)) throw canvasSourceFailure('map_repo_scope_unbound');
  if (input.base_revision !== source.source_revision) throw canvasSourceFailure('canvas_source_revision_mismatch');
  if (input.head_revision != null && !/^[a-f0-9]{40}$/.test(input.head_revision)) {
    throw canvasSourceFailure('map_radius_input_invalid', 400);
  }
  const { changed_files: requestedFiles, capability_ids: capabilityIds = [] } = input;
  const allowed = new Set(source.implementation_paths);
  if (!Array.isArray(requestedFiles) || requestedFiles.length > 1000 || !Array.isArray(capabilityIds)
    || (capabilityIds.length > 0 && !nodeOnly(capabilityIds))) {
    throw canvasSourceFailure('map_radius_input_invalid', 400);
  }
  if (requestedFiles.some(path => !allowed.has(path))) throw canvasSourceFailure('impact_anchor_missing');
  const row = await readCanvasSourceSlice(db);
  assertCanvasDigests(row, input);
  const head = input.head_revision;
  if (head === source.source_revision && requestedFiles.length) throw canvasSourceFailure('canvas_diff_files_mismatch');
  const changedFiles = head && head !== source.source_revision
    ? await readCanvasDiffPaths(head, gitOptions) : [...new Set(requestedFiles)].sort();
  if (changedFiles.some(path => !allowed.has(path))) throw canvasSourceFailure('impact_anchor_missing');
  if (requestedFiles.length && !isDeepStrictEqual([...new Set(requestedFiles)].sort(), changedFiles)) {
    throw canvasSourceFailure('canvas_diff_files_mismatch');
  }
  if (!changedFiles.length && !nodeOnly(capabilityIds)) throw canvasSourceFailure('map_radius_input_invalid', 400);
  const checkedAt = new Date().toISOString();
  const assertionSource = {
    journey_step_link_id: row.assertion_cell_id,
    assertion_revision: Number(row.assertion_revision),
    assertion_digest: assertionDigest(row.assertion_ref),
  };
  return {
    scope_key: source.scope_key, manifest_version: row.manifest_version,
    manifest_digest: row.manifest_digest, projection_digest: row.projection_digest,
    fact_revisions: { [input.repo]: row.source_revision },
    generated_at: checkedAt,
    freshness: { status: 'fresh', reason_code: null, checked_at: checkedAt, mapper_revision: row.source_revision },
    changed_files: [...new Set(changedFiles)],
    affected_nodes: [{
      capability_id: source.node_key, capability_name: row.name, owner: source.capability_code, impact_level: 'direct',
    }],
    required_assertions: [{
      assertion_id: row.assertion_ref, command: canonicalAssertionCommandText(row.assertion_ref),
      covers_capability_ids: [source.node_key], ...assertionSource, source_bindings: [assertionSource],
    }],
    unclaimed_files: [],
  };
}

function assertCanvasDigests(row, request) {
  if ((request.manifest_digest != null && request.manifest_digest !== row.manifest_digest)
    || (request.projection_digest != null && request.projection_digest !== row.projection_digest)) {
    throw canvasSourceFailure('canvas_source_digest_mismatch');
  }
}

async function readCanvasRoute(db, taskId) {
  const { rows: [route] } = await db.query(
    `SELECT t.payload ->> 'repo' AS payload_repo, t.payload ->> 'base_sha' AS payload_base_sha,
            r.repo, r.pipeline, r.map_scope,
            r.impact_contract_required, r.evidence,
            EXISTS (SELECT 1 FROM work_routing_receipts history WHERE history.task_id=t.id
                      AND (history.repo=ANY($2::text[]) OR history.evidence ? 'canvas_source_slice')) AS canvas_history
       FROM tasks t LEFT JOIN LATERAL (
         SELECT * FROM work_routing_receipts WHERE task_id=t.id
          ORDER BY anchor_generation DESC, created_at DESC LIMIT 1
       ) r ON true WHERE t.id=$1`,
    [taskId, [source.scope_key, source.source_repo]],
  );
  return route;
}

export async function assertCanvasImpactRoute(db, taskId, contract, requestedRepo = contract?.repo) {
  const route = await readCanvasRoute(db, taskId);
  if (!route?.canvas_history && ![route?.repo, route?.payload_repo, contract?.repo, requestedRepo].some(isCanvasRepository)) {
    return false;
  }
  if (!isCanvasRepository(requestedRepo) || !isCanvasRepository(contract?.repo)
    || contract.base_revision !== source.source_revision
    || !nodeOnly((contract.contract_body ?? contract).affected_capabilities?.map(item => item.capability_id))) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
  assertCanvasDigests(await assertCanvasRouteEvidence(db, route), contract);
  return true;
}

async function assertCanvasRouteEvidence(db, route) {
  if (!route || route.repo !== source.scope_key || route.payload_repo !== source.scope_key
    || route.payload_base_sha !== source.source_revision
    || route.pipeline !== 'headed_development' || !route.impact_contract_required || !nodeOnly(route.map_scope)
    || route.evidence?.base_sha !== source.source_revision || route.evidence?.canvas_source_slice !== canvasPolicyDigest) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
  return readCanvasSourceSlice(db);
}

export async function assertCanvasClaim(db, task, executorKind) {
  if (!isCanvasRepository(task?.payload?.repo)) return;
  if (executorKind !== 'headed-session') throw canvasSourceFailure('agent_repo_unsupported');
  await assertCanvasRouteEvidence(db, await readCanvasRoute(db, task.id));
}
