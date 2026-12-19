import { createHash } from 'node:crypto';

const objectId = /^[a-f0-9]{40}$/;
const modeTypes = new Map([
  ['040000', 'tree'],
  ['100644', 'blob'],
  ['100755', 'blob'],
  ['120000', 'blob'],
  ['160000', 'commit'],
]);

function treeDigest(children) {
  children.sort((left, right) => Buffer.compare(left.sortName, right.sortName));
  const contents = Buffer.concat(children.flatMap(child => [
    Buffer.from(`${child.mode} ${child.name}\0`),
    Buffer.from(child.sha, 'hex'),
  ]));
  return createHash('sha1').update(`tree ${contents.length}\0`).update(contents).digest('hex');
}

export function isValidRecursiveGitTree(rootSha, entries) {
  const root = { sha: rootSha, children: [] };
  const nodes = new Map([['', root]]);
  for (const { path, mode, type, sha } of entries) {
    if (typeof path !== 'string' || path.includes('\0') || Buffer.from(path).toString() !== path ||
        typeof sha !== 'string' || !objectId.test(sha) || !modeTypes.has(mode) ||
        modeTypes.get(mode) !== type || nodes.has(path)) return false;
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) return false;

    const name = parts.at(-1);
    const directory = type === 'tree';
    nodes.set(path, {
      name,
      mode: directory ? '40000' : mode,
      sortName: Buffer.from(directory ? name + '/' : name),
      sha,
      parentPath: path.slice(0, Math.max(0, path.lastIndexOf('/'))),
      children: directory ? [] : null,
    });
  }

  for (const node of nodes.values()) {
    if (node === root) continue;
    const parent = nodes.get(node.parentPath);
    if (!parent?.children) return false;
    parent.children.push(node);
  }
  return [...nodes.values()].every(({ sha, children }) => children === null || treeDigest(children) === sha);
}
