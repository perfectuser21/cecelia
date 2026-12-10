import { isDeepStrictEqual } from 'node:util';
import { transaction } from '../execution-directory/store.js';
import { createFixedGitReadSession, readCanvasBatchGitFile } from '../workflow-authoring/fixed-git-source.js';
import { CANVAS_SOURCE, canvasSourceFailure } from './canvas-batch-source-policy.js';
import { canonicalAssertionCommandText } from './gp-assertion-command.js';
import { assertionDigest } from './journey-assertion-receipt.js';
import { replaceRepoEdges } from './graph-store.js';
import { digestMapManifest } from './map-manifest-schema.js';
import { activateMapManifest, submitMapManifest } from './map-manifest-store.js';
import { projectMapManifest } from './map-projection-store.js';
import {
  CANVAS_STORAGE_SCOPE, STORAGE_REGRESSION_PATH, WITNESS_REPO,
  canvasStorageNode, exactFields, readCanvasStoragePolicy, storageRegistryConfig,
} from './canvas-storage-policy.js';

export async function lockCanvasStorageSource(db, scope) {
  await db.query('SELECT scope_key FROM map_scope_repositories WHERE scope_key=$1 AND repo=$1 FOR SHARE', [scope]);
}

function storageManifestFor(policy) {
  const binding = (entity_type, entity_id) => ({
    entity_type, entity_id, source_repo: CANVAS_SOURCE.source_repo, source_revision: policy.product.revision,
  });
  return {
    schema_version: 1,
    scope_key: policy.profile.scope,
    source_decision_id: policy.decision_id,
    value_streams: [{
      key: CANVAS_SOURCE.stream_key, name: '公域曝光', perceiver: '社交媒体电商素材团队', order: 1,
      brain_binding: binding('value_stream', policy.value_stream_id),
    }],
    capabilities: [{
      key: canvasStorageNode(policy.profile.scope), name: policy.profile.name, value_stream_key: CANVAS_SOURCE.stream_key, order: 1,
      exact_paths: policy.profile.paths, brain_binding: binding('capability', policy.capability_id),
    }],
    boundaries: [],
    crosscut_pool: [],
    shared_prerequisites: { applicable: false, items: [], reason: policy.profile.reason },
  };
}

const assertionRef = item => item.assertionRef ?? `manual:python3 -m pytest ${item.assertionPath}`;

async function readStorageAssertions(db, policy, ids, lock) {
  const caseIds = policy.profile.cases.map(item => item.caseId);
  if (!exactFields(ids, caseIds)) throw canvasSourceFailure('canvas_storage_source_unavailable');
  const { rows } = await db.query(
    `SELECT c.id, c.cell_key, c.assertion_ref, c.assertion_revision, st.source_sha256
       FROM activity_cells c
       JOIN activities a ON a.id=c.step_id AND a.activity_key=c.cell_key
         AND a.capability_key=$5 AND a.status IN ('planned','in_progress','done')
       JOIN steps st ON st.id=c.step_id_ref AND st.activity_id=a.id AND st.active AND st.key=c.cell_key
      WHERE c.id=ANY($1::uuid[]) AND c.journey_id=$2 AND c.cell_level='step' AND c.status <> 'skipped'
        AND c.assertion_source_repo=$3 AND c.assertion_source_commit=$4 AND c.assertion_revision=1
      ${lock ? 'FOR SHARE OF c, a, st' : ''}`,
    [Object.values(ids), policy.capability_id, policy.profile.witnessRepo ?? WITNESS_REPO,
      policy.witness.revision, CANVAS_SOURCE.capability_code],
  );
  return policy.profile.cases.map(item => {
    const { caseId, assertionKey, witnessPath } = item;
    const row = rows.find(candidate => candidate.id === ids[caseId] && candidate.cell_key === assertionKey);
    const ref = assertionRef(item);
    if (row?.assertion_ref !== ref || row.source_sha256 !== policy.witness.blobs[witnessPath].sha256) {
      throw canvasSourceFailure('canvas_storage_source_unavailable');
    }
    const binding = {
      journey_step_link_id: row.id, assertion_revision: Number(row.assertion_revision), assertion_digest: assertionDigest(ref),
    };
    return {
      assertion_id: ref, command: canonicalAssertionCommandText(ref), covers_capability_ids: [canvasStorageNode(policy.profile.scope)],
      ...binding, source_bindings: [binding],
    };
  });
}

async function createStorageAssertions(db, policy) {
  const ids = {};
  for (const item of policy.profile.cases) {
    const { caseId, assertionKey: key, witnessPath } = item;
    const { rows: [{ id: activity }] } = await db.query(
      `INSERT INTO activities(name,activity_key,capability_key,executor_kind,status)
       VALUES($1,$2,$3,'code','planned') RETURNING id`, [key, key, CANVAS_SOURCE.capability_code],
    );
    const { rows: [{ id: step }] } = await db.query(
      `INSERT INTO steps(activity_id,step_order,key,activity_key,source_sha256)
       VALUES($1,1,$2,$2,$3) RETURNING id`,
      [activity, key, policy.witness.blobs[witnessPath].sha256],
    );
    const { rows: [{ id: cell }] } = await db.query(
      `INSERT INTO activity_cells(journey_id,step_id,step_order,cell_kind,cell_key,assertion_ref,assertion_revision,
                                 assertion_source_repo,cell_level,step_id_ref,assertion_source_commit)
       VALUES($1,$2,1,'scenario',$3,$4,1,$5,'step',$6,$7) RETURNING id`,
      [policy.capability_id, activity, key, assertionRef(item), policy.profile.witnessRepo ?? WITNESS_REPO,
        step, policy.witness.revision],
    );
    ids[caseId] = cell;
  }
  return ids;
}

export async function readCanvasStorageSource(db, scope, policy = readCanvasStoragePolicy(undefined, scope), { lock = false } = {}) {
  const profile = policy.profile;
  const manifest = storageManifestFor(policy);
  const manifestDigest = digestMapManifest(manifest);
  const { rows: [row] } = await db.query(
    `SELECT m.id AS manifest_version_id, m.version AS manifest_version, m.manifest, m.digest AS manifest_digest,
            p.projection_digest, p.fact_revisions, n.name, n.attributes, r.adapter_config
       FROM map_scope_repositories r
       JOIN map_manifest_versions m ON m.scope_key=r.scope_key AND m.status='active'
       JOIN decisions d ON d.id=m.source_decision_id AND d.id=$8 AND d.status='active'
       JOIN map_projection_runs p ON p.manifest_version_id=m.id AND p.scope_key=r.scope_key
         AND p.manifest_digest=m.digest AND p.status='active'
       JOIN map_projection_nodes n ON n.run_id=p.id AND n.node_type='capability' AND n.node_key=$3
       JOIN capabilities c ON c.id=$4 AND c.status='active' AND c.capability_code=$7 AND c.parent_journey_id=$5
       JOIN value_streams s ON s.id=c.parent_journey_id AND s.status='active'
       JOIN graph_snapshot_versions g ON g.repo=r.repo AND g.source_revision=$6 AND g.row_count=0 AND g.scanner_version=$2
       JOIN fact_snapshot_headers h ON h.repo=r.repo AND h.kind='graph' AND h.source_revision=g.source_revision
         AND h.row_count=g.row_count AND h.scanner_version=g.scanner_version
      WHERE r.scope_key=$1 AND r.repo=$1 AND r.adapter_key=$2
      ${lock ? 'FOR SHARE OF r, m, d, p, n, c, s, g, h' : ''}`,
    [profile.scope, profile.adapter, canvasStorageNode(profile.scope),
      policy.capability_id, policy.value_stream_id, policy.product.revision, CANVAS_SOURCE.capability_code, policy.decision_id],
  );
  const { assertion_cell_ids: assertionIds, ...adapterConfig } = row?.adapter_config ?? {};
  if (!row || row.manifest_digest !== manifestDigest || digestMapManifest(row.manifest) !== manifestDigest
    || !isDeepStrictEqual(row.fact_revisions, { [profile.scope]: policy.product.revision })
    || row.attributes?.mapping_status !== 'verified'
    || !isDeepStrictEqual(row.attributes?.brain_binding, manifest.capabilities[0].brain_binding)
    || !isDeepStrictEqual(row.attributes?.exact_paths, profile.paths) || (row.attributes.path_prefixes ?? []).length !== 0
    || !isDeepStrictEqual(adapterConfig, {
      ...storageRegistryConfig(policy), manifest_version_id: row.manifest_version_id, projection_digest: row.projection_digest,
    })) throw canvasSourceFailure('canvas_storage_source_unavailable');
  return {
    scope_key: policy.profile.scope, source_revision: policy.product.revision, source_tree: policy.product.tree,
    policy_sha256: policy.policy_digest, manifest_digest: row.manifest_digest, manifest_version: row.manifest_version,
    projection_digest: row.projection_digest, name: row.name,
    required_assertions: await readStorageAssertions(db, policy, assertionIds, lock),
  };
}

export async function verifyCanvasStoragePins(policy, gitOptions) {
  const options = { ...gitOptions, gitSession: createFixedGitReadSession({ reuseBlobs: true }), deadline: Date.now() + 60000 };
  for (const [repo, pins] of [[CANVAS_SOURCE.source_repo, policy.product], [policy.profile.witnessRepo ?? WITNESS_REPO, policy.witness]]) {
    const version = { policy: pins, identity: { repo, revision: pins.revision, tree: pins.tree } };
    for (const path of Object.keys(pins.blobs)) {
      await readCanvasBatchGitFile(path, options, version);
    }
  }
}

export async function verifyCanvasStorageCandidateAssertions(db, head, gitOptions, policy, successor) {
  let tree = policy.candidate_tree;
  let candidateTest = policy.candidate_test;
  if (successor) {
    if (tree !== successor.predecessorTree) throw canvasSourceFailure('canvas_storage_candidate_assertion_mismatch');
    const { rowCount } = await db.query(
      "SELECT 1 FROM decisions WHERE id=$1 AND status='active' AND category='judgment'", [successor.decisionId],
    );
    if (rowCount !== 1) throw canvasSourceFailure('canvas_storage_candidate_assertion_mismatch');
    tree = successor.tree;
    candidateTest = successor.test;
  }
  const options = { ...gitOptions, gitSession: createFixedGitReadSession({ reuseBlobs: true }), deadline: Date.now() + 60000 };
  if (policy.candidate && head !== policy.candidate.revision) throw canvasSourceFailure('canvas_storage_candidate_assertion_mismatch');
  const blobs = {
    ...policy.candidate?.blobs,
    [STORAGE_REGRESSION_PATH]: policy.native_regression,
    ...Object.fromEntries((policy.profile.externalWitness ? [] : policy.profile.cases).map(
      ({ assertionPath, witnessPath }) => [assertionPath, policy.witness.blobs[witnessPath]],
    )),
  };
  if (policy.profile.candidateTestPath) blobs[policy.profile.candidateTestPath] = candidateTest;
  const version = { policy: { blobs }, identity: {
    repo: CANVAS_SOURCE.source_repo, revision: head, tree,
  } };
  for (const path of Object.keys(blobs)) {
    try {
      await readCanvasBatchGitFile(path, options, version);
    } catch (error) {
      if (!['definition_source_invalid', 'canvas_source_digest_mismatch'].includes(error.code)) throw error;
      throw canvasSourceFailure('canvas_storage_candidate_assertion_mismatch');
    }
  }
}

export async function registerCanvasStorageSource(pool, input, gitOptions, scope = CANVAS_STORAGE_SCOPE) {
  const policy = readCanvasStoragePolicy(undefined, scope);
  const profile = policy.profile;
  if (!exactFields(input, ['policy_digest']) || input.policy_digest !== policy.policy_digest) {
    throw canvasSourceFailure('canvas_storage_policy_mismatch');
  }
  await verifyCanvasStoragePins(policy, gitOptions);
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('implementation-ci-repositories'))");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`map-manifest:${profile.scope}`]);
    const { rowCount } = await client.query('SELECT 1 FROM map_scope_repositories WHERE scope_key=$1 OR repo=$1', [profile.scope]);
    if (rowCount) return { replayed: true, source: await readCanvasStorageSource(client, profile.scope, policy) };
    const config = storageRegistryConfig(policy);
    await client.query(
      'INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config) VALUES($1,$1,$2,$3)',
      [profile.scope, profile.adapter, config],
    );
    await replaceRepoEdges(pool, profile.scope, [], {
      sourceRevision: policy.product.revision, scannerVersion: profile.adapter, transactionClient: client,
    });
    const manifest = storageManifestFor(policy);
    const { manifest_version: draft } = await submitMapManifest(pool, manifest, { transactionClient: client });
    let projection;
    await activateMapManifest(pool, draft.id, {
      transactionClient: client,
      projector: async options => {
        ({ projection_run: projection } = await projectMapManifest(options));
      },
    });
    const assertionIds = await createStorageAssertions(client, policy);
    await client.query('UPDATE map_scope_repositories SET adapter_config=$2 WHERE scope_key=$1 AND repo=$1', [
      profile.scope, {
        ...config, manifest_version_id: draft.id, projection_digest: projection.projection_digest, assertion_cell_ids: assertionIds,
      },
    ]);
    return { replayed: false, source: await readCanvasStorageSource(client, profile.scope, policy) };
  });
}
