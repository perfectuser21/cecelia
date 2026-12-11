import * as fs from 'node:fs/promises';
import path from 'node:path';
import {fail,hashAgentSkillBundle} from './agent-skill-format.js';
import {readSkillTree} from './agent-skill-tree.js';
export {hashAgentSkillBundle} from './agent-skill-format.js';
function validateRegistry(row) {
  const metadata = row?.metadata?.agent_api;
  if (!row || row.status !== 'active' || typeof row.name !== 'string'
      || row.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name)
      || !metadata || typeof metadata.source_commit !== 'string'
      || !/^[0-9a-f]{40}$/.test(metadata.source_commit)
      || typeof metadata.bundle_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.bundle_sha256)) fail();
  return { name: row.name, source_commit: metadata.source_commit, bundle_sha256: metadata.bundle_sha256 };
}


export function createAgentSkillBundleReader(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) fail();
  return async function readAgentSkillBundle(row) {
    try {
      const registration = validateRegistry(row);
      if (await fs.realpath(root) !== root) fail();
      const files = await readSkillTree(root, registration);
      if (hashAgentSkillBundle(files) !== registration.bundle_sha256) fail();
      return {name: registration.name, files, source_commit: registration.source_commit, bundle_sha256: registration.bundle_sha256};
    } catch { fail(); }
  };
}
