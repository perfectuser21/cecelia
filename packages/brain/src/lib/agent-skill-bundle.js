import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const MAX_FILES = 100;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 300;
const MAX_DEPTH = 16;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const fail = () => { throw new Error('技能包无效或不可读取'); };

function validPath(value) {
  return typeof value === 'string' && value.length <= 1024
    && ![...value].some(char => char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    && decoder.decode(Buffer.from(value, 'utf8')) === value
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}

function validateFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) fail();
  const seen = new Set();
  let bytes = 0;
  for (const file of files) {
    if (!file || !validPath(file.path) || typeof file.content !== 'string'
        || file.path.split('/').length > MAX_DEPTH || seen.has(file.path)) fail();
    // Lone surrogates cannot be represented as valid UTF-8 without replacement.
    if (decoder.decode(Buffer.from(file.content, 'utf8')) !== file.content) fail();
    seen.add(file.path);
    bytes += Buffer.byteLength(file.content);
    if (bytes > MAX_BYTES) fail();
  }
  if (!seen.has('SKILL.md')) fail();
  for (const name of seen) {
    const parts = name.split('/');
    parts.pop();
    if (parts.some((_, i) => seen.has(parts.slice(0, i + 1).join('/')))) fail();
  }
}

// v1: ASCII domain + NUL, then for each UTF-8 bytewise-sorted path:
// uint64 big-endian path byte length, path bytes, uint64 content byte length, content bytes.
export function hashAgentSkillBundle(files) {
  validateFiles(files);
  const hash = createHash('sha256').update('agent-skill-bundle-v1\0');
  const length = bytes => {
    const result = Buffer.alloc(8);
    result.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(result).update(bytes);
  };
  for (const file of [...files].sort((a, b) => byteOrder(a.path, b.path))) {
    length(Buffer.from(file.path, 'utf8'));
    length(Buffer.from(file.content, 'utf8'));
  }
  return hash.digest('hex');
}

function sameStat(a, b) {
  return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => a[key] === b[key]);
}

function validateRegistry(row) {
  const metadata = row?.metadata?.agent_api;
  if (!row || row.status !== 'active' || typeof row.name !== 'string'
      || row.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name)
      || !metadata || typeof metadata.source_commit !== 'string'
      || !/^[0-9a-f]{40}$/.test(metadata.source_commit)
      || typeof metadata.bundle_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.bundle_sha256)) fail();
  return { name: row.name, source_commit: metadata.source_commit, bundle_sha256: metadata.bundle_sha256 };
}

// The administrator must keep root and its ancestors immutable during reads.
// Metadata rechecks detect concurrent changes; the registry hash authenticates the bytes returned.
export function createAgentSkillBundleReader(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) fail();
  return async function readAgentSkillBundle(row) {
    try {
      const registration = validateRegistry(row);
      if (await fs.realpath(root) !== root) fail();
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
      if (hashAgentSkillBundle(files) !== registration.bundle_sha256) fail();
      return { name: registration.name, files, source_commit: registration.source_commit, bundle_sha256: registration.bundle_sha256 };
    } catch {
      fail();
    }
  };
}
