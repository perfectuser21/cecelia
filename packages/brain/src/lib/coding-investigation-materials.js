import { createHash } from 'node:crypto';
import { pathOwnedCapabilities } from '../map/path-ownership.js';
import { defaultExactBlobReader, defaultExactCommitTreeReader } from '../orchestrator/remote-exact-commit-blob-resolver.js';
import { investigationRevision } from './coding-investigation-contract.js';

const sha = /^[a-f0-9]{40}$/;
const upstream = 'cursor/plugins';
const reviewMethod = [
  ['pstack/skills/poteto-mode/SKILL.md', '057af2d980ae336d8a64910b7ca95946e2c1bbdf',11227],
  ['pstack/skills/poteto-mode/playbooks/investigation.md', '854d56f69388e24d0d9262cb6b545e1484873ca1',920],
];
const investigationMethod = [
  ...reviewMethod,
  ['pstack/skills/sharpen/SKILL.md', '2a03402b704012a626e9351b4db9c05cfd3afd20', 816],
  ['pstack/skills/unslop/SKILL.md', '583fe48499c8f8f71bd2deef4228d1f0129c03c7', 2380],
];
const textSource = /(?:\.(?:md|ya?ml|[cm]?[jt]sx?|vue|css|html|py|sh|rb|rs|go|java|sql|toml|json)|(?:^|\/)(?:Makefile|Dockerfile))$/i;
const exclude = /(?:^|\/)(?:\.env(?:\.|$)|\.git\/|node_modules\/|vendor\/|dist\/|credentials?(?:\.|\/)|secrets?(?:\.|\/)|package-lock\.json|.*\.lock$)/i;

async function verifiedText(read, repo, blobSha) {
  const bytes = await read({repo, blobSha});
  const id = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  if (id !== blobSha) throw Error('coding_investigation_blob_mismatch');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function readMethod(revision) {
  return readVerifiedMethod(revision, reviewMethod);
}

async function readVerifiedMethod(revision, manifest) {
  if (revision !== investigationRevision) throw Error('coding_investigation_method_unverified');
  return Promise.all(manifest.map(async ([path, blob, size]) => {
    try {
      const response = await fetch(`https://raw.githubusercontent.com/${upstream}/${revision}/${path}`,
        {redirect:'error',signal:AbortSignal.timeout(8000)});
      if (!response.ok || !response.body) throw Error('coding_investigation_method_unavailable');
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > size) throw Error('coding_investigation_method_unverified');
        chunks.push(chunk);
      }
      if (length !== size) throw Error('coding_investigation_method_unverified');
      return await verifiedText(async()=>Buffer.concat(chunks),upstream,blob);
    } catch (error) {
      if (['coding_investigation_method_unverified','coding_investigation_blob_mismatch'].includes(error.message)) throw error;
      throw Object.assign(Error('coding_investigation_method_unavailable',{cause:error}),{status:503});
    }
  }));
}

export async function collectInvestigationMaterials(db, origin, deps = {}) {
  if (origin?.source_revision !== investigationRevision || !sha.test(origin.base_sha)
    || !/^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(origin.source_repo)
    || typeof origin.original_input !== 'string' || !origin.original_input.trim())
    throw Error('coding_investigation_origin_unverified');
  const {rows} = await db.query(`SELECT node.node_key,node.attributes FROM map_scope_repositories mapping
    JOIN map_projection_runs projection ON projection.scope_key=mapping.scope_key AND projection.status='active'
    JOIN map_manifest_versions manifest ON manifest.id=projection.manifest_version_id
      AND manifest.scope_key=mapping.scope_key AND manifest.status='active'
    JOIN map_projection_nodes node ON node.run_id=projection.id AND node.node_type='capability'
    WHERE mapping.repo IN ($1,split_part($2,'/',2)) AND lower(mapping.adapter_config->>'source_repo')=$2`,
  [origin.repo, origin.source_repo]);
  const tree = await (deps.readTree ?? defaultExactCommitTreeReader)({repo:origin.source_repo, headSha:origin.base_sha});
  const selected = new Set(origin.requested_paths ?? []);
  const keywords = origin.original_input.toLowerCase().match(/[a-z\d_-]{2,}/g) ?? [];
  const candidates = [];
  for (const entry of tree) {
    if (entry.type !== 'blob' || !['100644','100755'].includes(entry.mode) || !sha.test(entry.sha)
      || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 48000 || !textSource.test(entry.path)
      || exclude.test(entry.path)) continue;
    const owners = pathOwnedCapabilities(entry.path, rows);
    const rank = Number(selected.has(entry.path)) * 1000 + Number(owners.length === 1) * 100
      + keywords.filter(word => entry.path.toLowerCase().includes(word)).length;
    candidates.push({entry, scope:owners.length === 1 ? owners[0].node_key : null, rank});
  }
  candidates.sort((a,b) => b.rank - a.rank || a.entry.path.localeCompare(b.entry.path,'en'));
  let bytes = 0;
  const included = [];
  for (const candidate of candidates) {
    if (included.length === 24) break;
    if (bytes + candidate.entry.size > 280000) continue;
    included.push(candidate);
    bytes += candidate.entry.size;
  }
  const files = [];
  for (let i=0; i<included.length; i+=4) {
    const group = await Promise.all(included.slice(i,i+4).map(async ({entry,scope}) => {
      try {
        const content = await verifiedText(deps.readBlob ?? defaultExactBlobReader, origin.source_repo, entry.sha);
        return content.includes('\0') ? null : {path:entry.path,blob_sha:entry.sha,scope,content};
      } catch (error) {
        if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return null;
        throw error;
      }
    }));
    files.push(...group.filter(Boolean));
  }
  const plays = deps.readMethod
    ? await deps.readMethod(origin.source_revision)
    : await readVerifiedMethod(origin.source_revision, investigationMethod);
  return {source_repo:origin.source_repo,base_ref:origin.base_ref,base_sha:origin.base_sha,
    original_input:origin.original_input, eligible_files:candidates.length, requested_paths_complete:origin.requested_paths_complete ?? true, requested_paths:origin.requested_paths ?? [], source_revision:origin.source_revision,
    method:investigationMethod.map(([path,blob_sha],i) => ({path,blob_sha,content:plays[i]})), files};
}
