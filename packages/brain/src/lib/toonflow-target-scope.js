import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { MAX_PATH_LENGTH, pathOwnedCapabilities } from '../map/path-ownership.js';

const { TOONFLOW } = managedRepositories;
export const extensionlessFilename = /\b(?:dockerfile|containerfile|makefile|justfile|procfile|jenkinsfile|gemfile|rakefile|codeowners|readme|license|notice|changelog|contributing)\b/iu;

export async function readToonflowTargetOwners(client, paths, lock = false) {
  if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string' || !path
      || path.length > MAX_PATH_LENGTH || /[\\\p{Cc}]/u.test(path)
      || path.split('/').some(segment => !segment || segment === '.' || segment === '..'))) return null;
  const { rows } = await client.query(`SELECT node.node_key,node.attributes,manifest.id AS manifest_id,projection.id AS run_id
    FROM map_scope_repositories mapping
    JOIN map_projection_runs projection ON projection.scope_key=mapping.scope_key AND projection.status='active'
    JOIN map_manifest_versions manifest ON manifest.id=projection.manifest_version_id
      AND manifest.scope_key=mapping.scope_key AND manifest.status='active'
    JOIN map_projection_nodes node ON node.run_id=projection.id AND node.node_type='capability'
    WHERE mapping.repo=$1 AND lower(mapping.adapter_config->>'source_repo')=$2
    ${lock ? 'FOR SHARE OF mapping, projection, manifest, node' : ''}`, [TOONFLOW.registry, TOONFLOW.repo]);
  const owners = [];
  for (const path of paths) {
    const found = pathOwnedCapabilities(path, rows);
    if (found.length !== 1 || found[0].run_id !== rows[0].run_id) return null;
    owners.push({ path, nodeKey: found[0].node_key });
  }
  return { manifestVersionId: rows[0].manifest_id, projectionRunId: rows[0].run_id, owners };
}

// 明确的文件列表可以直接查图。含路径却无法完整解析时，保留原话交给调查。
export function readToonflowTargetList(command, singleFile) {
  if (singleFile) return { requestedPaths: [singleFile], requestedPathsComplete: true };
  const text = command.trim().replace(/[。.!！]$/u, '');
  const change = /(?:修改|更新|编辑|修复|调整|删除|新增|添加|重构|\b(?:fix|edit|update|remove|add)\b)\s*/iu.exec(text);
  const restAfterVerb = change ? text.slice(change.index + change[0].length).trim() : text;
  // 只移除句首用来标识仓库的引用，文件名内的 Toonflow 字样属于真实路径。
  const target = restAfterVerb.replace(/^(?:(?:https?:\/\/github\.com\/|git@github\.com:)?perfectuser21\/zenithjoy-toonflow(?:\.git|\/blob\/[^\s，。`]+)?|(?:zenithjoy-)?toonflow)\s*的\s*/iu, '');
  const atom = /^(?:文件|脚本|根目录)?\s*(?:`([^`\n]+)`|([\w.@+/-]+))/u;
  const separator = /^\s*(?:以及|还有|和|与|及|、|，|,|\band\b)\s*/iu;
  const explicit = /(?:文件|脚本|根目录)\s*[`\w./-]|`[^`]+`|[\w@+-]+[./][\w@+./-]+/u;
  if (!explicit.test(target) && !extensionlessFilename.test(target)) return null;
  let rest = target;
  const paths = [];
  while (rest) {
    const match = atom.exec(rest);
    if (!match) break;
    paths.push(match[1] ?? match[2]);
    rest = rest.slice(match[0].length).trim();
    if (!rest || (/^的[\p{Script=Han}]+$/u.test(rest) && !/[与和或并另及]|修改|删除|更新|移除|创建|新增|添加/u.test(rest))) return { requestedPaths: [...new Set(paths)], requestedPathsComplete: true };
    const join = separator.exec(rest);
    if (!join || !rest.slice(join[0].length)) break;
    rest = rest.slice(join[0].length);
  }
  return { requestedPaths: [...new Set(paths)], requestedPathsComplete: false };
}
