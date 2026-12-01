import { isDeepStrictEqual } from 'node:util';
import { createFixedGitReadSession, readCanvasBatchGitFile } from '../workflow-authoring/fixed-git-source.js';
import { replaceRepoEdges } from './graph-store.js';
import { activateMapManifest, submitMapManifest } from './map-manifest-store.js';
import { projectMapManifest } from './map-projection-store.js';
import { canvasGraphEdges, canvasManifestFor, lockCanvasSource, readCanvasSourceSlice } from './canvas-batch-source.js';
import {
  CANVAS_ASSERTION_REF, CANVAS_INITIAL_VERSION, CANVAS_REGISTRY_CONFIG, CANVAS_REQUEST_UUID,
  CANVAS_SOURCE as source,
  CANVAS_SOURCE_EDGES, CANVAS_SOURCE_PROTOCOL, canvasSourceFailure, isCanvasRepository,
} from './canvas-batch-source-policy.js';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { transaction } from '../execution-directory/store.js';

const registryLock = "SELECT pg_advisory_xact_lock(hashtext('implementation-ci-repositories'))";

const reservedRepo = value => typeof value === 'string'
  && (isCanvasRepository(value) || value.trim().toLowerCase().split('/').at(-1).replace(/\.git$/, '') === source.scope_key);

export function reservesCanvasRegistryIdentity(input) {
  return input?.scope_key === source.scope_key || reservedRepo(input?.repo)
    || reservedRepo(input?.adapter_config?.source_repo)
    || (Array.isArray(input?.adapter_config?.aliases) && input.adapter_config.aliases.some(reservedRepo));
}

export async function registerCanvasBatchSource(pool, input, gitOptions = {}) {
  if (!isDeepStrictEqual(input, {
    scope_key: source.scope_key, repo: source.scope_key, adapter_key: CANVAS_SOURCE_PROTOCOL, adapter_config: CANVAS_REGISTRY_CONFIG,
  })) throw canvasSourceFailure('canvas_source_policy_mismatch');
  await verifyCanvasSource(CANVAS_INITIAL_VERSION, gitOptions);
  return withCanvasRegistry(pool, async client => {
    const { rowCount } = await client.query(
      'SELECT 1 FROM canvas_batch_source_slices WHERE scope_key=$1', [source.scope_key],
    );
    if (rowCount) {
      const slice = await readCanvasSourceSlice(client);
      if (slice.source_version !== CANVAS_INITIAL_VERSION.version) {
        throw canvasSourceFailure('canvas_source_revision_mismatch');
      }
      return { created: false, slice };
    }
    await assertUnclaimedScope(client);
    await assertCanonicalWorkflow(client);
    await client.query(
      'INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config) VALUES($1,$1,$2,$3)',
      [source.scope_key, CANVAS_SOURCE_PROTOCOL, CANVAS_REGISTRY_CONFIG],
    );
    const { referenceId, stepId, cellId } = await createAssertionCell(client);
    const { manifestId, projectionDigest } = await publishCanvasMap(pool, client, CANVAS_INITIAL_VERSION);
    await client.query(
      `INSERT INTO canvas_batch_source_slices
         (scope_key,repo,source_repo,source_revision,policy_sha256,manifest_version_id,
          projection_digest,activity_ref_id,step_id,assertion_cell_id)
       VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [source.scope_key, source.source_repo, source.source_revision, CANVAS_INITIAL_VERSION.digest,
        manifestId, projectionDigest, referenceId, stepId, cellId],
    );
    return { created: true, slice: await readCanvasSourceSlice(client) };
  });
}

export async function readCanvasSourceTransitions(db) {
  const { rows } = await db.query(
    `SELECT request_id, scope_key, previous_binding, current_binding, created_at
       FROM canvas_batch_source_transitions
      WHERE scope_key=$1 ORDER BY (current_binding->>'source_version')::smallint`,
    [source.scope_key],
  );
  return rows;
}

function matchingTransition(history, version, requestId) {
  const edge = history.find(transition => transition.current_binding.source_version === version);
  const request = history.find(transition => transition.request_id === requestId);
  if (edge !== request) throw canvasSourceFailure('canvas_source_transition_conflict');
  return edge;
}

export async function advanceCanvasBatchSource(pool, input, gitOptions = {}) {
  const requestId = input?.request_id;
  if (typeof requestId !== 'string' || !CANVAS_REQUEST_UUID.test(requestId)) {
    throw canvasSourceFailure('canvas_source_request_invalid', 400);
  }
  const edge = CANVAS_SOURCE_EDGES.find(({ from, to }) =>
    isDeepStrictEqual(input, { request_id: requestId, expected: from.identity, target: to.identity }));
  if (!edge) throw canvasSourceFailure('canvas_source_policy_mismatch');
  const { from, to } = edge;
  if (!matchingTransition(await readCanvasSourceTransitions(pool), to.version, requestId)) {
    await verifyCanvasSource(to, gitOptions);
    const changedPaths = await readCanvasDiffPaths(to.identity.revision, gitOptions, from);
    if (!isDeepStrictEqual(changedPaths, to.policy.baseline_changes)) {
      throw canvasSourceFailure('canvas_source_baseline_diff_mismatch', 422);
    }
  }
  return withCanvasRegistry(pool, async client => {
    await lockCanvasSource(client, true);
    const previous = await readCanvasSourceSlice(client);
    const existing = matchingTransition(await readCanvasSourceTransitions(client), to.version, requestId);
    if (existing) {
      if (previous.source_version !== to.version) throw canvasSourceFailure('canvas_source_transition_conflict');
      return { replayed: true, transition: existing, slice: previous };
    }
    if (previous.source_version !== from.version) throw canvasSourceFailure('canvas_source_transition_conflict');

    await client.query(
      'UPDATE map_scope_repositories SET adapter_config=$2 WHERE scope_key=$1 AND repo=$1',
      [source.scope_key, to.registryConfig],
    );
    await client.query(
      'UPDATE workflow_activity_refs SET source_commit=$2 WHERE id=$1',
      [previous.activity_ref_id, to.identity.revision],
    );
    await client.query(
      'UPDATE activity_cells SET assertion_source_commit=$2 WHERE id=$1',
      [previous.assertion_cell_id, to.identity.revision],
    );
    const { manifestId, projectionDigest } = await publishCanvasMap(pool, client, to, {
      id: previous.manifest_version_id, digest: previous.manifest_digest,
    });
    await client.query(
      `UPDATE canvas_batch_source_slices
          SET source_version=$2, source_revision=$3, policy_sha256=$4, manifest_version_id=$5, projection_digest=$6
        WHERE scope_key=$1`,
      [source.scope_key, to.version, to.identity.revision, to.digest, manifestId, projectionDigest],
    );
    const slice = await readCanvasSourceSlice(client);
    const { rows: [transition] } = await client.query(
      `INSERT INTO canvas_batch_source_transitions(request_id,scope_key,previous_binding,current_binding)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [requestId, source.scope_key, previous, slice],
    );
    return { replayed: false, transition, slice };
  });
}

async function verifyCanvasSource(version, gitOptions) {
  const gitSession = createFixedGitReadSession({ reuseBlobs: true });
  const deadline = Date.now() + 60_000;
  const files = new Map();
  for (const path of Object.keys(version.policy.blobs)) {
    files.set(path, (await readCanvasBatchGitFile(path, { ...gitOptions, gitSession, deadline }, version)).toString('utf8'));
  }
  const assertion = files.get(source.assertion_path);
  if (!assertion.includes('from "bun:test"')
    || !files.get(source.assertion_ci_path).includes(`bun test ${source.assertion_path}`)
    || canvasGraphEdges.some(edge => !files.get(edge.src_path).includes(`from "${edge.detail.specifier}"`))) {
    throw canvasSourceFailure('canvas_source_content_mismatch', 422);
  }
}

async function withCanvasRegistry(pool, operation) {
  try {
    return await transaction(pool, async client => {
      await client.query(registryLock);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`map-manifest:${source.scope_key}`]);
      return operation(client);
    });
  } catch (error) {
    if (['23505', 'GRAPH_SNAPSHOT_IMMUTABILITY_VIOLATION'].includes(error.code)) {
      throw canvasSourceFailure('canvas_source_registration_conflict');
    }
    throw error;
  }
}

async function publishCanvasMap(pool, transactionClient, version, expectedActive) {
  await replaceRepoEdges(pool, source.scope_key, canvasGraphEdges, {
    sourceRevision: version.identity.revision, scannerVersion: CANVAS_SOURCE_PROTOCOL, transactionClient,
  });
  const { manifest_version: manifest } = await submitMapManifest(pool, canvasManifestFor(version), { transactionClient });
  let projection;
  await activateMapManifest(pool, manifest.id, {
    transactionClient, expectedActive,
    projector: async options => {
      ({ projection_run: projection } = await projectMapManifest(options));
    },
  });
  return { manifestId: manifest.id, projectionDigest: projection.projection_digest };
}

async function assertUnclaimedScope(client) {
  const { rows } = await client.query(
    `SELECT repo,scope_key,adapter_config FROM map_scope_repositories
     UNION ALL SELECT NULL,scope_key,NULL FROM map_manifest_versions
     UNION ALL SELECT repo,NULL,NULL FROM fact_snapshot_headers
     UNION ALL SELECT repo,NULL,NULL FROM graph_snapshot_versions`,
  );
  if (rows.some(row => reservesCanvasRegistryIdentity(row))) {
    throw canvasSourceFailure('canvas_source_registration_conflict');
  }
}

async function assertCanonicalWorkflow(client) {
  await client.query('LOCK TABLE value_streams, capabilities, workflows, areas IN SHARE ROW EXCLUSIVE MODE');
  const { rows: [row] } = await client.query(
    `SELECT w.id FROM workflows w JOIN capabilities c ON c.id=w.capability_id
       JOIN value_streams s ON s.id=c.parent_journey_id
       JOIN decisions d ON d.id=$6 AND d.status='active'
      WHERE w.id=$1 AND w.key=$2 AND w.status='active' AND c.id=$3 AND c.capability_code=$4
        AND c.status='active' AND s.id=$5 AND s.status='active'
        AND w.source_repo IS NULL AND w.source_path IS NULL AND w.source_workflow IS NULL
        AND w.source_capability IS NULL AND w.contract_sync_revision=0
        AND w.current_definition_version_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM workflow_activity_refs WHERE workflow_id=w.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_definition_versions WHERE workflow_id=w.id)`,
    [source.workflow_id, source.workflow_key, source.capability_id, source.capability_code, source.stream_id,
      source.decision_id],
  );
  if (!row) throw canvasSourceFailure('canvas_source_workflow_mismatch');
}

async function createAssertionCell(client) {
  const { rows: [{ id: activityId }] } = await client.query(
    `INSERT INTO activities(name, activity_key, capability_key, executor_kind, status)
     VALUES ('Canvas 批量混剪源码回归', $1, $2, 'code', 'planned') RETURNING id`,
    [source.activity_key, source.workflow_key],
  );
  const { rows: [{ id: referenceId }] } = await client.query(
    `INSERT INTO workflow_activity_refs(workflow_id,slot_key,activity_id,sequence_no,active,
                                       source_repo,source_path,source_commit)
     VALUES ($1,$2,$3,1,true,$4,$5,$6) RETURNING id`,
    [source.workflow_id, source.activity_key, activityId, source.source_repo,
      source.implementation_entry, source.source_revision],
  );
  const { rows: [{ id: stepId }] } = await client.query(
    `INSERT INTO steps(activity_id,step_order,key,activity_key,source_sha256)
     VALUES ($1,1,$2,$2,$3) RETURNING id`,
    [activityId, source.activity_key, source.blobs[source.assertion_path].sha256],
  );
  const { rows: [{ id: cellId }] } = await client.query(
    `INSERT INTO activity_cells(journey_id,step_id,step_order,cell_kind,cell_key,
                                 assertion_ref,assertion_revision,assertion_source_repo,cell_level,step_id_ref,assertion_source_commit)
     VALUES ($1,$2,1,'scenario',$3,$4,1,$5,'step',$6,$7) RETURNING id`,
    [source.capability_id, activityId, source.activity_key, CANVAS_ASSERTION_REF, source.source_repo, stepId,
      source.source_revision],
  );
  return { referenceId, stepId, cellId };
}
