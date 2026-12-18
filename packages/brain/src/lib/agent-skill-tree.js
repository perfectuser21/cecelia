import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {MAX_FILES,MAX_BYTES,MAX_ENTRIES,MAX_DEPTH,decoder,byteOrder,fail,validPath} from './agent-skill-format.js';
function sameStat(a, b) {
  return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => a[key] === b[key]);
}


export async function readSkillTree(root, registration) {
  // Recheck every directory and open file after traversal to detect concurrent replacement.
  const checks = [];
  const files = [];
  let entries = 0;
  let bytes = 0;
  const record = async (name, kind) => {
    const stat = await fs.lstat(name, { bigint: true });
    if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) fail();
    checks.push({ name, stat });
    return stat;
  };
  await record(root, 'dir');
  const commitRoot = path.join(root, registration.source_commit);
  await record(commitRoot, 'dir');
  const skillRoot = path.join(commitRoot, registration.name);
  await record(skillRoot, 'dir');
  async function walk(directory, prefix = '') {
    const names = await fs.readdir(directory, { encoding: 'buffer' });
    entries += names.length;
    if (entries > MAX_ENTRIES) fail();
    for (const rawName of names) {
      const name = decoder.decode(rawName);
      if (!Buffer.from(name).equals(rawName)) fail();
      const relative = prefix ? `${prefix}/${name}` : name;
      if (!validPath(relative) || relative.split('/').length > MAX_DEPTH) fail();
      const absolute = path.join(directory, name);
      const stat = await fs.lstat(absolute, { bigint: true });
      if (stat.isDirectory()) {
        checks.push({ name: absolute, stat });
        await walk(absolute, relative);
      } else if (stat.isFile()) {
        if (files.length >= MAX_FILES || stat.size > BigInt(MAX_BYTES - bytes)) fail();
        const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat({ bigint: true });
          if (!before.isFile() || !sameStat(stat, before)) fail();
          const size = Number(before.size);
          const data = Buffer.alloc(size + 1);
          let offset = 0;
          while (offset < data.length) {
            const result = await handle.read(data, offset, data.length - offset, offset);
            if (!result.bytesRead) break;
            offset += result.bytesRead;
          }
          if (offset !== size || !sameStat(before, await handle.stat({ bigint: true }))) fail();
          files.push({ path: relative, content: decoder.decode(data.subarray(0, size)) });
          bytes += size;
          checks.push({ name: absolute, stat: before });
        } finally {
          await handle.close();
        }
      } else fail();
    }
  }
  await walk(skillRoot);
  for (const check of checks) {
    if (!sameStat(check.stat, await fs.lstat(check.name, { bigint: true }))) fail();
  }
  files.sort((a, b) => byteOrder(a.path, b.path));
  return files;
}
