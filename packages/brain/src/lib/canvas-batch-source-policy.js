import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const CANVAS_SOURCE = freeze(JSON.parse(readFileSync(
  new URL('./canvas-batch-source-policy.json', import.meta.url), 'utf8',
)));
if (CANVAS_SOURCE.schema_version !== 1) throw new Error('Unsupported Canvas source policy version');

export const CANVAS_SOURCE_PROTOCOL = 'canvas-batch-source-v1';
export const CANVAS_ASSERTION_REF = `manual:bun test ${CANVAS_SOURCE.assertion_path} --test-name-pattern=groups`;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const canvasPolicyDigest = sha256(JSON.stringify(CANVAS_SOURCE));

export const CANVAS_REGISTRY_CONFIG = Object.freeze({
  source_repo: CANVAS_SOURCE.source_repo,
  source_revision: CANVAS_SOURCE.source_revision,
});

export function isCanvasRepository(repo) {
  if (typeof repo !== 'string') return false;
  const value = repo.trim().toLowerCase().replace(/\.git$/, '');
  return value === CANVAS_SOURCE.scope_key || [
    '', 'https://github.com/', 'ssh://git@github.com/', 'git@github.com:', 'github.com/',
  ].some(prefix => value === `${prefix}${CANVAS_SOURCE.source_repo}`);
}

export function canvasSourceFailure(code, status = 409) {
  return Object.assign(new Error(code), { code, status });
}
