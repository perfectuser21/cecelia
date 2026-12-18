import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
export const MAX_FILES = 100;
export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_ENTRIES = 300;
export const MAX_DEPTH = 16;
export const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const fail = () => { throw new Error('技能包无效或不可读取'); };

export function validPath(value) {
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
