import { isDeepStrictEqual } from 'node:util';
import { pathOwnedCapabilities } from '../map/path-ownership.js';
import { digest } from '../orchestrator/commander-decision.js';
import { automaticF1Domain } from './director-f1-domains.js';
import { freezeDirectorScope, F1_RESOLVER } from './director-scope.js';

const repo = 'perfectuser21/cecelia';
const area = 'bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358';
const project = 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';

const approved = Object.freeze({
  '9c3e7554-d1c3-4d29-ba9b-fa618ab91720': Object.freeze({
    requestHash: '9bb6f0ce0af3094abfce0c99430914002dfd3b80155a87923e159047cc3bccf0',
    path: 'scripts/ci/__tests__/basic-director-f1-serial.test.mjs',
  }),
  '48a5c338-3e17-495a-b815-48cc3064a71b': Object.freeze({
    requestHash: '74d8053bd10ab48e1d84b6b828373761ce9aa613349e1e6a06f6bfc933f02529',
    path: 'scripts/ci/__tests__/basic-director-f1-ownership.test.mjs',
  }),
});

export function isLegacyF1Request(request) {
  return request?.area_id === area && request.project_id === project && Object.hasOwn(approved, request.request_id);
}

export function isF1Request(request) {
  return isLegacyF1Request(request) || (request?.area_id === area && request.project_id === project
    && Boolean(automaticF1Domain(request)));
}

async function centralRepository(db) {
  const names = ['cecelia', repo, `https://github.com/${repo}`, `https://github.com/${repo}.git`, `git@github.com:${repo}.git`];
  const { rows } = await db.query(`SELECT scope_key,repo,adapter_key,adapter_config
    FROM map_scope_repositories
    WHERE repo=ANY($1::text[]) OR adapter_config->>'path'=ANY($1::text[])
      OR adapter_config->'aliases' ?| $1::text[]
    FOR SHARE`, [names]);
  if (rows.length !== 1) return false;
  const { scope_key, repo: name, adapter_key, adapter_config: config } = rows[0];
  return scope_key === 'cecelia' && name === 'cecelia' && adapter_key === 'legacy-ledger-v1'
    && Array.isArray(config?.aliases) && config.aliases.includes(repo) && !Object.hasOwn(config, 'source_repo');
}

export async function resolveF1Scope(db, request, grant, { projectionRunId = null } = {}) {
  if (!isF1Request(request) || grant?.area_id !== area || grant.project_id !== project
    || grant.coding?.map_node !== 'F1' || !(Date.parse(grant.expires_at) > Date.now())) return null;
  const entry = approved[request.request_id];
  const domain = entry ? null : automaticF1Domain(request);
  if (Object.entries(grant.coding.request_map_nodes ?? {}).some(([id, node]) => Object.hasOwn(approved, id) || node === 'F1')
    || (!entry && Object.hasOwn(grant.coding.request_map_nodes ?? {}, request.request_id))
    || (entry && digest(request) !== entry.requestHash) || !await centralRepository(db)) return null;

  const { rows: [projection] } = await db.query(`SELECT p.scope_key,p.id AS projection_run_id,p.projection_digest,p.manifest_version_id,
      p.manifest_digest,m.manifest->'capabilities' AS capabilities
    FROM map_projection_runs p
    JOIN map_manifest_versions m ON m.id=p.manifest_version_id AND m.scope_key='cecelia'
      AND ${projectionRunId ? "m.status IN ('active','superseded')" : "m.status='active'"}
    WHERE p.scope_key='cecelia' AND ${projectionRunId ? "p.id=$1 AND p.status IN ('active','superseded')" : "p.status='active'"} FOR SHARE OF p,m`,
  projectionRunId ? [projectionRunId] : []);
  if (!Array.isArray(projection?.capabilities)) return null;
  const { rows } = await db.query(`SELECT node_key,attributes FROM map_projection_nodes
    WHERE run_id=$1 AND node_type='capability' FOR SHARE`, [projection.projection_run_id]);
  const expected = new Map(projection.capabilities.map(cap => [cap.key, cap]));
  if (rows.length !== expected.size || rows.length !== projection.capabilities.length) return null;
  for (const { node_key, attributes } of rows) {
    const cap = expected.get(node_key);
    if (!cap || !isDeepStrictEqual(attributes?.path_prefixes, cap.path_prefixes ?? [])
      || !isDeepStrictEqual(attributes?.exact_paths, cap.exact_paths ?? [])) return null;
  }
  const exact = entry ? [entry.path] : domain.exact_paths;
  const prefixes = entry ? [] : domain.path_prefixes;
  for (const path of [...exact, ...prefixes.map(prefix => `${prefix}scope-probe`)]) {
    const owners = pathOwnedCapabilities(path, rows);
    if (owners.length !== 1 || owners[0].node_key !== 'F1') return null;
  }
  for (const node of rows.filter(node => node.node_key !== 'F1')) {
    const paths = node.attributes?.exact_paths ?? [];
    const otherPrefixes = node.attributes?.path_prefixes ?? [];
    if (paths.some(path => prefixes.some(prefix => path.startsWith(prefix)))
      || otherPrefixes.some(path => prefixes.some(prefix => path.startsWith(prefix)))) return null;
  }
  const { projection_run_id, projection_digest, manifest_version_id, manifest_digest } = projection;
  if (!projection_run_id || !projection_digest || !manifest_version_id || !manifest_digest) return null;
  return freezeDirectorScope(request, 'F1', [...exact], projection, F1_RESOLVER,
    domain ? { path_prefixes: [...prefixes], domain: domain.name, domain_version: 1 } : {});
}
