import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readToonflowRecoveryGitHub } from './toonflow-shipping-recovery.js';

const { TOONFLOW } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;
const treeModes = { tree: ['040000'], blob: ['100644', '100755', '120000'], commit: ['160000'] };
const validSha = value => typeof value === 'string' && SHA.test(value);
const blocked = code => ({ status: 'blocked', code });
const validPath = path => typeof path === 'string' && !/[\0\\\uFFFD]/u.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

async function readCommitFiles(revision, readGitHub) {
  const root = `/repos/${TOONFLOW.repo}/git`;
  const commit = await readGitHub(`${root}/commits/${revision}`);
  if (commit?.sha !== revision || !validSha(commit.tree?.sha)) throw Error('Toonflow commit mismatch');
  const tree = await readGitHub(`${root}/trees/${commit.tree.sha}?recursive=1`);
  if (tree?.sha !== commit.tree.sha || tree.truncated !== false || !Array.isArray(tree.tree)) {
    throw Error('Toonflow tree incomplete');
  }
  const entries = new Map();
  const parents = new Set();
  for (const entry of tree.tree) {
    const { path, type, mode, sha } = entry ?? {};
    if (!validPath(path) || !validSha(sha) || !Object.hasOwn(treeModes, type)
      || !treeModes[type].includes(mode) || entries.has(path)) throw Error('Toonflow tree entry invalid');
    entries.set(path, { type, mode, sha });
    const slash = path.lastIndexOf('/');
    if (slash !== -1) parents.add(path.slice(0, slash));
  }
  for (const parent of parents) {
    if (entries.get(parent)?.type !== 'tree') throw Error('Toonflow tree parent missing');
  }
  for (const [path, value] of entries) {
    if (value.type !== 'tree') continue;
    if (!parents.has(path)) throw Error('Toonflow tree has an unaccounted directory');
    entries.delete(path);
  }
  return entries;
}

function delta(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()]);
  const changes = new Map();
  for (const path of paths) {
    const previous = before.get(path) ?? null;
    const next = after.get(path) ?? null;
    if (!isDeepStrictEqual(previous, next)) changes.set(path, { previous, next });
  }
  return changes;
}

// Compare full tree deltas so renames, deletions and type/mode changes use the
// same proof as ordinary edits. Matching blobs are deliberate: changes to a
// touched file on the new base require a separate development review.
export async function verifyToonflowRecoveryChangeScope(identity, { readGitHub = readToonflowRecoveryGitHub } = {}) {
  const revisions = [identity?.old_base, identity?.old_head, identity?.base, identity?.head];
  if (identity?.status !== 'identity_verified' || identity.repo !== TOONFLOW.repo || !revisions.every(validSha)) {
    return blocked('TOONFLOW_RECOVERY_IDENTITY_REQUIRED');
  }
  try {
    const [oldBase, oldHead, base, head] = await Promise.all(revisions.map(revision => readCommitFiles(revision, readGitHub)));
    const previous = delta(oldBase, oldHead);
    if (!previous.size || !isDeepStrictEqual(previous, delta(base, head))) {
      return blocked('TOONFLOW_RECOVERY_CHANGE_SCOPE_MISMATCH');
    }
    return { status: 'change_scope_verified', identity, paths: [...previous.keys()].sort() };
  } catch {
    return blocked('TOONFLOW_RECOVERY_CHANGE_SCOPE_UNAVAILABLE');
  }
}
