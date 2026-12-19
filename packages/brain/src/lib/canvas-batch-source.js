import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { assertToonflowBootstrapRoute, hasToonflowBootstrapScope } from './toonflow-coding-bootstrap.js';
import { assertAudioPlanClaim, audioPlanFailure, hasAudioPlanMarker, isAudioPlanRoute } from './audio-source-plan-authority.js';
import { isDeepStrictEqual } from 'node:util';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { lockCanvasStorageSource, readCanvasStorageSource, verifyCanvasStorageCandidateAssertions } from './canvas-storage-source.js';
import {
  CANVAS_ASSET_DETAILS_BASE, CANVAS_ASSET_DETAILS_SCOPE,
  CANVAS_CUMULATIVE_BROWSER_BASE, CANVAS_CUMULATIVE_BROWSER_SCOPE,
  CANVAS_FAILED_BACKUP_RETENTION_BASE, CANVAS_FAILED_BACKUP_RETENTION_SCOPE,
  CANVAS_LIVE_CAPACITY_BASE, CANVAS_LIVE_CAPACITY_NODE, CANVAS_LIVE_CAPACITY_SCOPE,
  CANVAS_LIVE_CAPACITY_V2_BASE, CANVAS_LIVE_CAPACITY_V2_SCOPE,
  CANVAS_MASHUP_FIFTEEN_BASE, CANVAS_MASHUP_FIFTEEN_SCOPE,
  CANVAS_MASHUP_OUTPUT_ACTIONS_BASE, CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE,
  CANVAS_SHARED_ASSETS_BASE, CANVAS_SHARED_ASSETS_SCOPE, CANVAS_STAGING_WAN_RECOVERY_BASE,
  CANVAS_STAGING_WAN_RECOVERY_SCOPE, CANVAS_STORAGE_NODE, CANVAS_STORAGE_SCOPE,
  CANVAS_STORAGE_SCOPE_NAMES, canvasStorageNode, readCanvasStoragePolicy,
} from './canvas-storage-policy.js';
import { canonicalAssertionCommandText } from './gp-assertion-command.js';
import { assertionDigest } from './journey-assertion-receipt.js';
import { digestMapManifest } from './map-manifest-schema.js';
import {
  CANVAS_ASSERTION_REF, CANVAS_SOURCE as source, CANVAS_SOURCE_VERSIONS,
  CANVAS_SOURCE_PROTOCOL, canvasSourceFailure, isCanvasRepository,
} from './canvas-batch-source-policy.js';

export const canvasGraphEdges = source.imports.map(([src_path, dst_path, specifier]) => ({
  src_path, dst_path, edge_type: 'import', detail: { specifier },
}));

export function canvasManifestFor({ registryConfig }) {
  const binding = (entity_type, entity_id) => ({ entity_type, entity_id, ...registryConfig });
  return {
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
}
const onlyNode = (keys, node) => Array.isArray(keys) && keys.length === 1 && keys[0] === node;
const nodeOnly = keys => onlyNode(keys, source.node_key);
export function canvasStorageScopeFor(keys, revision) {
  if (onlyNode(keys, CANVAS_LIVE_CAPACITY_NODE)) {
    if (revision === CANVAS_FAILED_BACKUP_RETENTION_BASE) return CANVAS_FAILED_BACKUP_RETENTION_SCOPE;
    if (revision === CANVAS_LIVE_CAPACITY_BASE) return CANVAS_LIVE_CAPACITY_SCOPE;
    if (revision === CANVAS_LIVE_CAPACITY_V2_BASE) return CANVAS_LIVE_CAPACITY_V2_SCOPE;
  }
  if (revision === CANVAS_MASHUP_FIFTEEN_BASE && nodeOnly(keys)) return CANVAS_MASHUP_FIFTEEN_SCOPE;
  if (!onlyNode(keys, CANVAS_STORAGE_NODE)) return undefined;
  if (revision === CANVAS_MASHUP_OUTPUT_ACTIONS_BASE) return CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE;
  if (revision === CANVAS_ASSET_DETAILS_BASE) return CANVAS_ASSET_DETAILS_SCOPE;
  if (revision === CANVAS_CUMULATIVE_BROWSER_BASE) return CANVAS_CUMULATIVE_BROWSER_SCOPE;
  if (revision === CANVAS_STAGING_WAN_RECOVERY_BASE) return CANVAS_STAGING_WAN_RECOVERY_SCOPE;
  return revision === CANVAS_SHARED_ASSETS_BASE ? CANVAS_SHARED_ASSETS_SCOPE : CANVAS_STORAGE_SCOPE;
}

export async function readCanvasRoutingSlice(db, storageScope, lock = false) {
  if (storageScope !== undefined) {
    if (lock) await lockCanvasStorageSource(db, storageScope);
    return readCanvasStorageSource(db, storageScope);
  }
  if (lock) await lockCanvasSource(db);
  return readCanvasSourceSlice(db);
}
const canonicalEdges = edges => edges.map(edge => JSON.stringify([
  edge.src_path, edge.dst_path, edge.edge_type, edge.detail?.specifier, Object.keys(edge.detail ?? {}).sort(),
])).sort();
const edgeProof = canonicalEdges(canvasGraphEdges);

export async function lockCanvasSource(db, exclusive = false) {
  await db.query(
    `SELECT scope_key FROM canvas_batch_source_slices WHERE scope_key=$1 FOR ${exclusive ? 'UPDATE' : 'SHARE'}`,
    [source.scope_key],
  );
}

function hasCompatibleActiveMap(row, activeMap) {
  if (activeMap.id === row.manifest_version_id) {
    return activeMap.projection_digest === row.projection_digest;
  }
  const { crosscut_pool: pinnedCrosscuts, source_decision_id: _pinnedDecision, ...pinned } = row.manifest;
  const { crosscut_pool: activeCrosscuts, source_decision_id: _activeDecision, ...active } = activeMap.manifest;
  return Array.isArray(activeCrosscuts) && activeCrosscuts.length > pinnedCrosscuts.length
    && pinnedCrosscuts.every(crosscut => activeCrosscuts.some(item => isDeepStrictEqual(item, crosscut)))
    && isDeepStrictEqual(active, pinned)
    && digestMapManifest(activeMap.manifest) === activeMap.manifest_digest;
}

export async function readCanvasSourceSlice(db) {
  const { rows: [candidate] } = await db.query(
    `SELECT s.*, m.manifest, m.digest AS manifest_digest, m.version AS manifest_version,
            jsonb_build_object('id',active_m.id,'manifest',active_m.manifest,'manifest_digest',active_m.digest,
              'projection_digest',active_p.projection_digest) AS active_map,
            p.fact_revisions, n.name, n.attributes, g.row_count, g.scanner_version,
            c.assertion_ref, c.assertion_revision, c.assertion_source_commit, a.id AS activity_id,
            reg.adapter_config,
            (SELECT jsonb_agg(to_jsonb(e) - 'repo' - 'source_revision' - 'id' - 'created_at')
               FROM graph_edge_snapshots AS e
              WHERE e.repo=s.repo AND e.source_revision=s.source_revision) AS graph_edges
       FROM canvas_batch_source_slices s
       JOIN map_scope_repositories reg ON reg.scope_key=s.scope_key AND reg.repo=s.repo
       JOIN map_manifest_versions m ON m.id=s.manifest_version_id AND m.scope_key=s.scope_key
         AND m.status IN ('active', 'superseded')
       JOIN map_projection_runs p ON p.manifest_version_id=m.id AND p.scope_key=s.scope_key
         AND p.manifest_digest=m.digest AND p.projection_digest=s.projection_digest AND p.status=m.status
       JOIN map_projection_nodes n ON n.run_id=p.id AND n.node_type='capability' AND n.node_key=$3
       JOIN map_manifest_versions active_m ON active_m.scope_key=s.scope_key AND active_m.status='active'
       JOIN map_projection_runs active_p ON active_p.manifest_version_id=active_m.id AND active_p.scope_key=s.scope_key
         AND active_p.manifest_digest=active_m.digest AND active_p.fact_revisions=p.fact_revisions AND active_p.status='active'
       JOIN map_projection_nodes active_n ON active_n.run_id=active_p.id AND active_n.node_type=n.node_type
         AND active_n.node_key=n.node_key AND active_n.name=n.name AND active_n.attributes=n.attributes
       JOIN decisions active_d ON active_d.id=active_m.source_decision_id AND active_d.status='active'
       JOIN graph_snapshot_versions g ON g.repo=s.repo AND g.source_revision=s.source_revision
       JOIN fact_snapshot_headers h ON h.kind='graph' AND h.repo=g.repo AND h.source_revision=g.source_revision
         AND h.scanner_version=g.scanner_version AND h.row_count=g.row_count
       JOIN workflow_activity_refs ar ON ar.id=s.activity_ref_id AND ar.active AND ar.workflow_id=$4
         AND ar.slot_key=$8 AND ar.source_repo=s.source_repo AND ar.source_commit=s.source_revision AND ar.source_path=$10
       JOIN workflows w ON w.id=ar.workflow_id AND w.key=$5 AND w.status='active' AND w.capability_id=$6
       JOIN capabilities cap ON cap.id=w.capability_id AND cap.parent_journey_id=$7 AND cap.status='active'
         AND cap.capability_code=$9
       JOIN value_streams stream ON stream.id=cap.parent_journey_id AND stream.status='active'
       JOIN decisions d ON d.id=m.source_decision_id AND d.status='active'
       JOIN activities a ON a.id=ar.activity_id AND a.activity_key=$8 AND a.capability_key=$5
         AND a.status IN ('planned','in_progress','done')
       JOIN steps st ON st.id=s.step_id AND st.activity_id=a.id AND st.active AND st.key=$8
         AND st.source_sha256=$12
       JOIN activity_cells c ON c.id=s.assertion_cell_id AND c.step_id=a.id AND c.journey_id=cap.id
         AND c.cell_key=$8 AND c.assertion_source_repo=s.source_repo AND c.status <> 'skipped'
         AND c.step_id_ref=st.id AND c.cell_level='step' AND c.assertion_source_commit=s.source_revision
      WHERE s.scope_key=$1 AND s.repo=$1 AND s.source_repo=$2 AND reg.adapter_key=$11`,
    [source.scope_key, source.source_repo, source.node_key,
      source.workflow_id, source.workflow_key, source.capability_id, source.stream_id,
      source.activity_key, source.capability_code, source.implementation_entry,
      CANVAS_SOURCE_PROTOCOL, source.blobs[source.assertion_path].sha256],
  );
  const { active_map: activeMap, ...row } = candidate ?? {};
  const version = CANVAS_SOURCE_VERSIONS.find(version => version.version === row.source_version);
  if (!version || row.source_revision !== version.identity.revision
    || !isDeepStrictEqual(row.adapter_config, version.registryConfig)) {
    throw canvasSourceFailure('canvas_source_slice_unavailable');
  }
  const manifest = canvasManifestFor(version);
  const manifestDigest = digestMapManifest(manifest);
  if (row.policy_sha256 !== version.digest || row.manifest_digest !== manifestDigest
    || digestMapManifest(row.manifest) !== manifestDigest
    || !hasCompatibleActiveMap(row, activeMap)
    || !isDeepStrictEqual(row.fact_revisions, { [source.scope_key]: version.identity.revision })
    || row.attributes?.mapping_status !== 'verified'
    || !isDeepStrictEqual(row.attributes?.brain_binding, manifest.capabilities[0].brain_binding)
    || !isDeepStrictEqual(row.attributes?.exact_paths, source.implementation_paths)
    || (row.attributes.path_prefixes ?? []).length !== 0
    || row.scanner_version !== CANVAS_SOURCE_PROTOCOL
    || Number(row.row_count) !== edgeProof.length
    || !isDeepStrictEqual(canonicalEdges(row.graph_edges ?? []), edgeProof)
    || row.assertion_ref !== CANVAS_ASSERTION_REF || Number(row.assertion_revision) !== version.version) {
    throw canvasSourceFailure('canvas_source_slice_unavailable');
  }
  return { ...row, source_tree: version.identity.tree };
}

export async function canvasRoutingEvidence(db, decision) {
  const storageScope = canvasStorageScopeFor(decision.map_scope, decision.evidence.base_sha);
  if (decision.pipeline !== 'headed_development' || (!storageScope && !nodeOnly(decision.map_scope))) {
    throw canvasSourceFailure('routing_map_scope_unresolved');
  }
  const row = await readCanvasRoutingSlice(db, storageScope);
  assertCanvasRevision(row, decision.evidence.base_sha);
  return {
    ...decision.evidence, canvas_source_slice: row.policy_sha256,
    ...(storageScope ? { canvas_storage_scope: storageScope } : {}),
  };
}

export async function assertCanvasRoutingSourceCurrent(db, evidence) {
  const row = await readCanvasRoutingSlice(db, evidence.canvas_storage_scope, true);
  assertCanvasRevision(row, evidence.base_sha);
  if (row.policy_sha256 !== evidence.canvas_source_slice) throw canvasSourceFailure('canvas_source_route_mismatch');
}

export async function resolveCanvasImpactRadius(db, input, gitOptions) {
  const scopes = [input.scope, input.scope_key].filter(value => value !== undefined);
  const { changed_files: requestedFiles, capability_ids: capabilityIds = [] } = input;
  const explicitStorageScope = scopes.find(scope => CANVAS_STORAGE_SCOPE_NAMES.includes(scope));
  const storageScope = explicitStorageScope ?? canvasStorageScopeFor(capabilityIds, input.base_revision);
  const scope = storageScope ?? source.scope_key;
  const node = storageScope ? canvasStorageNode(storageScope) : source.node_key;
  if (scopes.some(value => value !== scope)) throw canvasSourceFailure('map_repo_scope_unbound');
  const row = await readCanvasRoutingSlice(db, storageScope);
  assertCanvasRevision(row, input.base_revision);
  if (input.head_revision != null && !/^[a-f0-9]{40}$/.test(input.head_revision)) {
    throw canvasSourceFailure('map_radius_input_invalid', 400);
  }
  const head = input.head_revision;
  const storagePolicy = storageScope ? readCanvasStoragePolicy(undefined, storageScope) : null;
  const profile = storagePolicy?.profile;
  const candidateSuccessor = profile?.candidateSuccessor;
  const successor = candidateSuccessor && candidateSuccessor.revision === head ? candidateSuccessor : null;
  const paths = successor ? [...profile.candidatePaths, successor.additionalPath].sort()
    : profile?.candidatePaths ?? source.implementation_paths;
  const allowed = new Set(paths);
  if (!Array.isArray(requestedFiles) || requestedFiles.length > 1000 || !Array.isArray(capabilityIds)
    || (capabilityIds.length > 0 && !onlyNode(capabilityIds, node))) {
    throw canvasSourceFailure('map_radius_input_invalid', 400);
  }
  if (requestedFiles.some(path => !allowed.has(path))) throw canvasSourceFailure('impact_anchor_missing');
  assertCanvasDigests(row, input);
  if (head === row.source_revision && requestedFiles.length) throw canvasSourceFailure('canvas_diff_files_mismatch');
  const version = storageScope
    ? { identity: { repo: source.source_repo, revision: row.source_revision } }
    : CANVAS_SOURCE_VERSIONS.find(candidate => candidate.version === row.source_version);
  const changedFiles = head && head !== row.source_revision
    ? await readCanvasDiffPaths(head, gitOptions, version) : [...new Set(requestedFiles)].sort();
  if (changedFiles.some(path => !allowed.has(path))) throw canvasSourceFailure('impact_anchor_missing');
  if (storageScope && head) {
    if (!isDeepStrictEqual(changedFiles, paths)) {
      throw canvasSourceFailure('canvas_storage_diff_paths_mismatch');
    }
    await verifyCanvasStorageCandidateAssertions(db, head, gitOptions, storagePolicy, successor);
  }
  if (requestedFiles.length && !isDeepStrictEqual([...new Set(requestedFiles)].sort(), changedFiles)) {
    throw canvasSourceFailure('canvas_diff_files_mismatch');
  }
  if (!changedFiles.length && !onlyNode(capabilityIds, node)) throw canvasSourceFailure('map_radius_input_invalid', 400);
  const checkedAt = new Date().toISOString();
  const assertionSource = storageScope ? null : canvasAssertionSource(row);
  return {
    scope_key: scope, manifest_version: row.manifest_version,
    manifest_digest: row.manifest_digest, projection_digest: row.projection_digest,
    fact_revisions: { [input.repo]: row.source_revision },
    generated_at: checkedAt,
    freshness: { status: 'fresh', reason_code: null, checked_at: checkedAt, mapper_revision: row.source_revision },
    changed_files: [...new Set(changedFiles)],
    affected_nodes: [{
      capability_id: node, capability_name: row.name, owner: source.capability_code, impact_level: 'direct',
    }],
    required_assertions: storageScope ? row.required_assertions : [{
      assertion_id: row.assertion_ref, command: canonicalAssertionCommandText(row.assertion_ref),
      covers_capability_ids: [node], ...assertionSource, source_bindings: [assertionSource],
    }],
    unclaimed_files: [],
  };
}

function canvasAssertionSource(row) {
  return {
    journey_step_link_id: row.assertion_cell_id,
    assertion_revision: Number(row.assertion_revision),
    assertion_digest: assertionDigest(row.assertion_ref),
  };
}

function hasCanvasAssertionBinding(assertion, row) {
  const { assertion_id, covers_capability_ids, source_bindings, journey_step_link_id, assertion_revision, assertion_digest } = assertion;
  const expected = canvasAssertionSource(row);
  return assertion_id === row.assertion_ref && nodeOnly(covers_capability_ids)
    && isDeepStrictEqual({ journey_step_link_id, assertion_revision, assertion_digest }, expected)
    && (source_bindings == null || isDeepStrictEqual(source_bindings, [expected]));
}

function assertCanvasRevision(row, revision) {
  if (revision !== row.source_revision) throw canvasSourceFailure('canvas_source_revision_mismatch');
}

function assertCanvasDigests(row, request) {
  if ((request.manifest_digest != null && request.manifest_digest !== row.manifest_digest)
    || (request.projection_digest != null && request.projection_digest !== row.projection_digest)) {
    throw canvasSourceFailure('canvas_source_digest_mismatch');
  }
}

export async function readCanvasRoute(db, taskId) {
  const { rows: [route] } = await db.query(
    `SELECT t.payload ->> 'repo' AS payload_repo, t.payload ->> 'base_sha' AS payload_base_sha,
            t.payload ->> 'routing_receipt_id' AS payload_receipt_id,
            t.payload ->> 'base_repo' AS payload_base_repo, t.payload ->> 'base_ref' AS payload_base_ref,
            t.payload ->> 'branch' AS payload_branch, t.claimed_by, t.claimed_at::text AS claim_epoch,
            t.executor_kind, t.status, t.task_type, t.project_id AS task_project_id,
            t.payload->'audio_source_plan' AS payload_audio_source_plan,
            t.payload ? 'audio_source_plan' AS payload_has_audio_plan,
            r.id AS receipt_id, r.repo, r.pipeline, r.map_scope, r.audio_source_plan_id,
            r.map_scope_validation_version, r.impact_contract_required, r.evidence,
            EXISTS (SELECT 1 FROM work_routing_receipts history WHERE history.task_id=t.id
                      AND history.audio_source_plan_id IS NOT NULL) AS audio_plan_history,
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

export async function assertCanvasImpactRoute(db, taskId, contract, requestedRepo = contract?.repo, { lock = false } = {}) {
  let route = await readCanvasRoute(db, taskId);
  if (isAudioPlanRoute(route)) throw audioPlanFailure('audio_source_implementation_required');
  if (!route?.canvas_history && ![route?.repo, route?.payload_repo, contract?.repo, requestedRepo].some(isCanvasRepository)) {
    return false;
  }
  const storageScope = canvasStorageScopeFor(route?.map_scope, route?.payload_base_sha);
  const node = storageScope ? canvasStorageNode(storageScope) : source.node_key;
  if (!isCanvasRepository(requestedRepo) || !isCanvasRepository(contract?.repo)
    || !onlyNode((contract.contract_body ?? contract).affected_capabilities?.map(item => item.capability_id), node)) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
  const row = await readCanvasRoutingSlice(db, storageScope, lock);
  if (lock) route = await readCanvasRoute(db, taskId);
  assertCanvasRouteEvidence(route, row);
  if (contract.base_revision !== row.source_revision) throw canvasSourceFailure('canvas_source_route_mismatch');
  const proof = contract.contract_body ?? contract;
  if ((proof.fact_revisions != null
      && !isDeepStrictEqual(proof.fact_revisions, { [contract.repo]: row.source_revision }))
    || (proof.freshness_evidence?.mapper_revision != null
      && proof.freshness_evidence.mapper_revision !== row.source_revision)) {
    throw canvasSourceFailure('canvas_source_revision_mismatch');
  }
  if (storageScope && (contract.contract_body || proof.required_assertions?.length)
    && !isDeepStrictEqual(proof.required_assertions, row.required_assertions)) {
    throw canvasSourceFailure('canvas_source_assertion_mismatch');
  }
  if (!storageScope && proof.required_assertions?.length
    && (proof.required_assertions.length !== 1 || !hasCanvasAssertionBinding(proof.required_assertions[0], row))) {
    throw canvasSourceFailure('canvas_source_assertion_mismatch');
  }
  assertCanvasDigests(row, contract);
  return true;
}

export function assertCanvasRouteEvidence(route, { source_revision, policy_sha256, scope_key }) {
  const storageScope = CANVAS_STORAGE_SCOPE_NAMES.includes(scope_key) ? scope_key : undefined;
  const node = storageScope ? canvasStorageNode(storageScope) : source.node_key;
  if (!route || route.repo !== source.scope_key || route.payload_repo !== source.scope_key
    || route.payload_base_sha !== source_revision || route.payload_receipt_id !== route.receipt_id
    || route.payload_branch !== route.evidence?.branch
    || route.pipeline !== 'headed_development' || !route.impact_contract_required || !onlyNode(route.map_scope, node)
    || route.evidence?.canvas_storage_scope !== storageScope
    || route.evidence?.base_sha !== source_revision || route.evidence?.canvas_source_slice !== policy_sha256) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
}

export async function assertManagedToonflowRoute(db, task) {
  const { matchesToonflowCodingPayload, matchesToonflowCodingRoute } = managedRepositories;
  if (task?.task_type !== 'codex_dev' || !matchesToonflowCodingPayload(task.payload)
    || !matchesToonflowCodingRoute(await readCanvasRoute(db, task.id))) {
    throw canvasSourceFailure('canvas_source_route_mismatch');
  }
}

export async function assertCanvasClaim(db, task, executorKind, { lock = false, audioClaim } = {}) {
  if (!isCanvasRepository(task?.payload?.repo) && !hasAudioPlanMarker(task?.payload)) return;
  const route = await readCanvasRoute(db, task.id);
  if (isAudioPlanRoute(route)) {
    await assertAudioPlanClaim(db, route, executorKind, audioClaim);
    return;
  }
  if (executorKind !== 'headed-session') throw canvasSourceFailure('agent_repo_unsupported');
  if (hasToonflowBootstrapScope(route?.map_scope)) {
    assertToonflowBootstrapRoute(route);
    return;
  }
  const storageScope = canvasStorageScopeFor(route?.map_scope, route?.payload_base_sha);
  const row = await readCanvasRoutingSlice(db, storageScope, lock);
  assertCanvasRouteEvidence(lock ? await readCanvasRoute(db, task.id) : route, row);
}
